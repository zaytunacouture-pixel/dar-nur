#!/usr/bin/env node
// Assemble dist/, le dossier servi par Cloudflare (Worker « fichiers statiques
// seuls », sans script) : exactement les fichiers que GitHub Pages publie
// aujourd'hui, copiés octet pour octet, puis contrôlés.
//
// 1. Sélection : fichiers suivis par Git (jamais un fichier local non versionné),
//    filtrés par les règles de Jekyll (« . », « _ », « # », « ~ ») et par la
//    liste « exclude » de _config.yml, lue telle quelle : une exclusion ajoutée
//    pour GitHub Pages s'applique aussi à Cloudflare.
// 2. Liste d'autorisation : seuls les types de fichiers d'un site public passent ;
//    un type inconnu ou un JSON non répertorié bloque l'assemblage.
// 3. Garde-fous : dossiers et fichiers internes, fiches non publiées, secrets,
//    clés JWT autres qu'« anon », catalogue (champs autorisés du plan B),
//    sitemap et canoniques, limites Cloudflare. Une seule erreur = rien n'est écrit.
// 4. Écrit dist/ + _redirects (formes d'URL de GitHub Pages) + 404.html, et
//    _headers « noindex » pour la préproduction.
//
// Usage : node scripts/cloudflare/assembler-dist.mjs [--sortie dist] [--preprod]
//         [--manifeste fichier.json] [--racine dossier] [--accepter-arbre-modifie]
//         [--sans-ecriture]   (contrôles et manifeste seulement, dist/ inchangé)
// Aucune dépendance npm.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ICI = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (nom, defaut) => { const i = args.indexOf(nom); return i >= 0 ? args[i + 1] : defaut; };
const RACINE = path.resolve(opt('--racine', path.join(ICI, '..', '..')));
const SORTIE = path.resolve(RACINE, opt('--sortie', 'dist'));
const PREPROD = args.includes('--preprod');
const MANIFESTE = opt('--manifeste', null);
const REGLES = JSON.parse(fs.readFileSync(path.join(ICI, 'regles-publication.json'), 'utf8'));
const { champsNonAutorises, problemesInstantane } = await import(pathToFileURL(path.join(RACINE, 'scripts/lib/catalogue-public.mjs')));

const erreurs = [];
const avert = [];
const err = m => erreurs.push(m);

// ── 1. Fichiers suivis ────────────────────────────────────────────────────────
const git = (...a) => execFileSync('git', ['-C', RACINE, ...a], { encoding: 'utf8', maxBuffer: 64 << 20 });
const suivis = git('ls-files', '-z', '-s').split('\0').filter(Boolean).map(l => {
  const [meta, chemin] = l.split('\t');
  return { mode: meta.split(' ')[0], chemin };
});
const modifies = git('status', '--porcelain', '--untracked-files=no').trim();
if (modifies && !args.includes('--accepter-arbre-modifie')) {
  err(`arbre de travail modifié (fichiers suivis) : dist/ doit refléter un commit exact.\n${modifies}`);
}
const commit = git('rev-parse', 'HEAD').trim();

// ── 2. Règles Jekyll + _config.yml ────────────────────────────────────────────
function lireExclusions() {
  const yml = fs.readFileSync(path.join(RACINE, '_config.yml'), 'utf8');
  const cles = yml.split('\n').filter(l => /^[a-z_]+\s*:/i.test(l)).map(l => l.split(':')[0].trim());
  const inconnues = cles.filter(c => c !== 'exclude');
  // include, keep_files, plugins… changeraient ce que Jekyll publie : on refuse
  // d'assembler plutôt que de deviner.
  if (inconnues.length) err(`_config.yml contient des clés non gérées par l'assemblage : ${inconnues.join(', ')}`);
  const liste = []; let dans = false;
  for (const l of yml.split('\n')) {
    if (/^exclude\s*:/.test(l)) { dans = true; continue; }
    if (dans && /^\S/.test(l)) dans = false;
    const m = dans && l.match(/^\s*-\s*(.+?)\s*$/);
    if (m) liste.push(m[1].replace(/^["']|["']$/g, ''));
  }
  if (!liste.length) err('_config.yml : liste « exclude » introuvable ou vide');
  return liste;
}
const EXCLUSIONS = lireExclusions();
// File.fnmatch de Ruby sans FNM_PATHNAME : « * » traverse aussi les « / ».
const motif = m => new RegExp('^' + m.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
const MOTIFS = EXCLUSIONS.map(e => ({ e, re: motif(e.replace(/\/$/, '')), prefixe: e.replace(/\/$/, '') }));
function publieParJekyll(chemin) {
  const segments = chemin.split('/');
  if (segments.some(s => /^[._#]/.test(s) || s.endsWith('~'))) return false;
  // Jekyll (EntryFilter#glob_include?) : correspondance du motif OU chemin qui
  // commence par le motif (ex. « scripts/ » écarte tout le dossier).
  return !MOTIFS.some(({ re, prefixe }) => re.test(chemin) || chemin.startsWith(prefixe));
}

// ── 3. Sélection et liste d'autorisation ──────────────────────────────────────
const retenus = [];
for (const { mode, chemin } of suivis) {
  if (!publieParJekyll(chemin)) continue;
  if (mode === '120000') { err(`lien symbolique (ignoré par GitHub Pages, refusé ici) : ${chemin}`); continue; }
  if (mode === '160000') { err(`sous-module : ${chemin}`); continue; }
  retenus.push(chemin);
}
const ext = c => (c.match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
for (const c of retenus) {
  if (!REGLES.extensions_autorisees.includes(ext(c))) err(`type de fichier non autorisé : ${c}`);
  if (ext(c) === 'json' && !REGLES.json_publics.includes(c)) err(`JSON non répertorié dans regles-publication.json (risque d'export de données) : ${c}`);
  const premier = c.split('/')[0];
  if (REGLES.dossiers_interdits.includes(premier)) err(`dossier interne : ${c}`);
  if (REGLES.fichiers_interdits.includes(c)) err(`fichier interne : ${c}`);
  if (REGLES.extensions_interdites.includes(ext(c))) err(`extension interne : ${c}`);
  for (const p of REGLES.non_publies) if (c.startsWith(p.prefixe)) err(`fiche non publiée (${p.raison}) : ${c}`);
}

// ── 4. Contenu : secrets, JWT, références aux fiches non publiées ─────────────
const TEXTE = new Set(['html', 'css', 'js', 'json', 'xml', 'txt', 'svg', 'webmanifest']);
const SECRETS = REGLES.motifs_secrets.map(s => ({ ...s, re: new RegExp(s.motif) }));
const lire = c => fs.readFileSync(path.join(RACINE, c));
const base64url = s => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
let jwtAnon = 0;
const empreintes = {};
let octets = 0;
for (const c of retenus) {
  const b = lire(c);
  octets += b.length;
  empreintes[c] = crypto.createHash('sha256').update(b).digest('hex');
  if (b.length > REGLES.limites.taille_fichier_octets) err(`fichier au-delà de 25 Mio (limite Cloudflare) : ${c} (${b.length} o)`);
  else if (b.length > REGLES.limites.taille_fichier_alerte_octets) avert.push(`fichier volumineux : ${c} (${(b.length / 1048576).toFixed(1)} Mio)`);
  if (!TEXTE.has(ext(c))) continue;
  const t = b.toString('utf8');
  for (const s of SECRETS) if (s.re.test(t)) err(`secret possible (${s.nom}) dans ${c}`);
  for (const m of t.matchAll(/eyJ[A-Za-z0-9_-]{8,}\.(eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}/g)) {
    let role = '?';
    try { role = JSON.parse(base64url(m[1])).role; } catch { /* illisible */ }
    if (role === 'anon') jwtAnon++; else err(`jeton JWT de rôle « ${role} » dans ${c} (seule la clé publique anon est admise)`);
  }
  for (const p of REGLES.non_publies) if (p.reference && t.includes(p.reference)) err(`référence à une fiche non publiée (${p.raison}) dans ${c}`);
}

// ── 5. Catalogue statique (garde-fous du plan B) ──────────────────────────────
let catalogue = null;
try { catalogue = JSON.parse(lire('data/catalogue.json').toString('utf8')); } catch (e) { err(`data/catalogue.json illisible : ${e.message}`); }
if (catalogue) {
  const hors = champsNonAutorises(catalogue);
  if (hors.length) err(`data/catalogue.json : champs hors liste autorisée : ${hors.slice(0, 10).join(', ')}`);
  for (const p of problemesInstantane(catalogue, null)) err(`data/catalogue.json : ${p}`);
  if ((catalogue.products || []).length < REGLES.limites.produits_minimum) err(`data/catalogue.json : ${(catalogue.products || []).length} produits, minimum attendu ${REGLES.limites.produits_minimum}`);
}

// ── 6. Formes d'URL (sitemap, canoniques) ─────────────────────────────────────
const ensemble = new Set(retenus);
const versFichier = url => {
  const p = decodeURIComponent(new URL(url).pathname).replace(/^\//, '');
  if (p === '' ) return 'index.html';
  if (p.endsWith('/')) return p + 'index.html';
  return ensemble.has(p) ? p : ensemble.has(p + '.html') ? p + '.html' : p + '/index.html';
};
for (const f of REGLES.obligatoires) if (!ensemble.has(f)) err(`fichier obligatoire absent : ${f}`);
let urlsSitemap = 0;
if (ensemble.has('sitemap.xml')) {
  for (const m of lire('sitemap.xml').toString('utf8').matchAll(/<loc>([^<]+)<\/loc>/g)) {
    urlsSitemap++;
    if (!/^https:\/\/dar-nur\.fr(\/|$)/.test(m[1])) err(`sitemap : URL hors domaine ${m[1]}`);
    else if (!ensemble.has(versFichier(m[1]))) err(`sitemap : ${m[1]} ne correspond à aucun fichier publié`);
  }
}
let canoniques = 0;
for (const c of retenus.filter(c => c.endsWith('.html'))) {
  const m = lire(c).toString('utf8').match(/<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i);
  if (!m) continue;
  canoniques++;
  if (m[1].startsWith('https://dar-nur.fr/') && !ensemble.has(versFichier(m[1]))) err(`canonique de ${c} → ${m[1]} : aucun fichier publié`);
}

// ── 7. _redirects : mêmes formes d'URL que GitHub Pages ───────────────────────
// html_handling « none » (wrangler.jsonc) : Cloudflare sert chaque fichier à son
// chemin exact (/cgv.html, /miels/index.html : 200, comme GitHub Pages). Les
// formes que GitHub Pages résout en plus sont recréées ici :
//   /dossier   → 301 vers /dossier/        (GitHub : 301 ; Cloudflare par défaut : 307)
//   /dossier/  → contenu de /dossier/index.html (200)
//   /page      → contenu de /page.html          (200)
const regles = ['/ /index.html 200'];
for (const c of [...retenus].sort()) {
  if (!c.endsWith('.html')) continue;
  if (c.endsWith('/index.html')) {
    const d = '/' + c.slice(0, -'index.html'.length);
    regles.push(`${d.slice(0, -1)} ${d} 301`, `${d} ${d}index.html 200`);
  } else if (c !== 'index.html' && c !== '404.html') {
    regles.push(`/${c.slice(0, -5)} /${c} 200`);
  }
}
for (const r of regles) if (r.length > 1000) err(`règle _redirects trop longue : ${r.slice(0, 80)}…`);
if (regles.length > REGLES.limites.redirections_statiques) err(`${regles.length} règles _redirects, limite Cloudflare ${REGLES.limites.redirections_statiques}`);

// ── 8. Limites Cloudflare ─────────────────────────────────────────────────────
const total = retenus.length + 1; // + 404.html
if (total > REGLES.limites.fichiers_max) err(`${total} fichiers, limite Cloudflare Free ${REGLES.limites.fichiers_max}`);

// ── Bilan ─────────────────────────────────────────────────────────────────────
const bilan = {
  commit, preprod: PREPROD, fichiers_publies: retenus.length, octets,
  urls_sitemap: urlsSitemap, canoniques, regles_redirects: regles.length, jwt_anon: jwtAnon,
  exclusions_config: EXCLUSIONS.length, avertissements: avert, erreurs,
};
if (erreurs.length) {
  console.error(`✘ Assemblage refusé : ${erreurs.length} erreur(s). Rien n'a été écrit.`);
  for (const e of erreurs.slice(0, 60)) console.error('  - ' + e);
  if (MANIFESTE) fs.writeFileSync(MANIFESTE, JSON.stringify(bilan, null, 1));
  process.exit(1);
}

if (args.includes('--sans-ecriture')) {
  bilan.empreintes = empreintes;
  if (MANIFESTE) fs.writeFileSync(MANIFESTE, JSON.stringify(bilan, null, 1));
  console.log(`✔ contrôle sans écriture (${commit.slice(0, 8)}) : ${retenus.length} fichiers publiables, ${regles.length} règles _redirects.`);
  process.exit(0);
}

// ── Écriture (dossier vidé puis recréé) ───────────────────────────────────────
if (path.relative(RACINE, SORTIE).startsWith('..') || SORTIE === RACINE) {
  console.error(`✘ dossier de sortie hors du dépôt ou égal à sa racine : ${SORTIE}`); process.exit(1);
}
fs.rmSync(SORTIE, { recursive: true, force: true });
for (const c of retenus) {
  const dest = path.join(SORTIE, c);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(RACINE, c), dest);
}
fs.copyFileSync(path.join(ICI, '404.html'), path.join(SORTIE, '404.html'));
fs.writeFileSync(path.join(SORTIE, '_redirects'), `# Généré par scripts/cloudflare/assembler-dist.mjs depuis ${commit}\n` + regles.join('\n') + '\n');
if (PREPROD) fs.writeFileSync(path.join(SORTIE, '_headers'), '/*\n  X-Robots-Tag: noindex, nofollow\n');

// Relecture : chaque fichier écrit est identique à sa source.
for (const c of retenus) {
  const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(SORTIE, c))).digest('hex');
  if (h !== empreintes[c]) { console.error(`✘ copie altérée : ${c}`); process.exit(1); }
}
bilan.empreintes = empreintes;
if (MANIFESTE) fs.writeFileSync(MANIFESTE, JSON.stringify(bilan, null, 1));
console.log(`✔ dist/ assemblé depuis ${commit.slice(0, 8)}${PREPROD ? ' (préproduction, noindex)' : ''} : ${retenus.length} fichiers identiques à la source + 404.html, ${(octets / 1e6).toFixed(1)} Mo, ${regles.length} règles _redirects, ${urlsSitemap} URL de sitemap et ${canoniques} canoniques résolues, ${jwtAnon} clé(s) anon.`);
for (const a of avert) console.log('  ⚠ ' + a);
