#!/usr/bin/env node
// Banc des garde-fous de assembler-dist.mjs, sur un petit dépôt Git synthétique
// créé dans le dossier temporaire (le vrai dépôt n'est jamais touché) : chaque
// cas injecte une fuite ou une anomalie et vérifie que l'assemblage la refuse,
// ou l'écarte en silence quand GitHub Pages l'écarte aussi.
//
// Usage : node scripts/cloudflare/test-assemblage.mjs     (aucune dépendance, aucun réseau)

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ICI = path.dirname(fileURLToPath(import.meta.url));
const VRAI = path.resolve(ICI, '..', '..');
const ASSEMBLER = path.join(ICI, 'assembler-dist.mjs');

function depot(modifs = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dn-assemblage-'));
  const produits = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, slug: `p${i}`, name: `Produit ${i}`, category_id: 'miels', price_value: 10, active: true, product_variants: [] }));
  const fichiers = {
    '_config.yml': fs.readFileSync(path.join(VRAI, '_config.yml'), 'utf8'),
    'scripts/lib/catalogue-public.mjs': fs.readFileSync(path.join(VRAI, 'scripts/lib/catalogue-public.mjs'), 'utf8'),
    'index.html': '<!doctype html><link rel="canonical" href="https://dar-nur.fr/"><title>Accueil</title>',
    'miels/index.html': '<!doctype html><link rel="canonical" href="https://dar-nur.fr/miels/"><title>Miels</title>',
    'cgv.html': '<!doctype html><title>CGV</title>',
    'robots.txt': 'User-agent: *\nAllow: /\n',
    'sitemap.xml': '<urlset><url><loc>https://dar-nur.fr</loc></url><url><loc>https://dar-nur.fr/miels/</loc></url></urlset>',
    'favicon.ico': 'ico',
    'js/config.js': "const SUPABASE_ANON = 'sb_publishable_exemple';",
    'data/catalogue.json': JSON.stringify({ v: 1, products: produits, categories: [{ id: 'miels', label: 'Miels', active: true }], brands: [], offers: [] }),
    'data/search-index.json': '{"items":[]}',
    'README.md': '# interne', 'fiches/_data/x.json': '{}', 'scripts/outil.sh': 'echo', 'CNAME': 'dar-nur.fr',
    ...modifs,
  };
  for (const [f, c] of Object.entries(fichiers)) {
    if (c === null) continue;
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), c);
  }
  const g = (...a) => execFileSync('git', ['-C', d, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false', ...a], { stdio: 'pipe' });
  g('init', '-q'); g('add', '-A'); g('commit', '-q', '-m', 'synthetique');
  return d;
}
const lancer = (d, ...a) => spawnSync(process.execPath, [ASSEMBLER, '--racine', d, ...a], { encoding: 'utf8' });

const jwt = role => ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', Buffer.from(JSON.stringify({ role, iss: 'supabase' })).toString('base64url'), 'c2lnbmF0dXJlZmFjdGljZQ'].join('.');
const cas = [
  ['référence : dépôt sain', {}, true, d => {
    const liste = fs.readdirSync(path.join(d, 'dist'), { recursive: true }).map(String).map(s => s.replace(/\\/g, '/')).sort();
    const attendu = ['404.html', '_redirects', 'cgv.html', 'data', 'data/catalogue.json', 'data/search-index.json', 'favicon.ico', 'index.html', 'js', 'js/config.js', 'miels', 'miels/index.html', 'robots.txt', 'sitemap.xml'];
    if (JSON.stringify(liste) !== JSON.stringify(attendu)) return `contenu de dist/ inattendu : ${liste.join(', ')}`;
    const r = fs.readFileSync(path.join(d, 'dist/_redirects'), 'utf8');
    for (const l of ['/ /index.html 200', '/miels /miels/ 301', '/miels/ /miels/index.html 200', '/cgv /cgv.html 200']) if (!r.includes(l + '\n')) return `règle absente : ${l}`;
    if (fs.existsSync(path.join(d, 'dist/_headers'))) return 'production : _headers ne doit pas exister';
  }],
  ['préproduction : en-tête noindex', {}, true, d => (fs.readFileSync(path.join(d, 'dist/_headers'), 'utf8').includes('X-Robots-Tag: noindex') ? null : 'noindex absent'), ['--preprod']],
  ['type de fichier non autorisé (PDF)', { 'rapport.pdf': '%PDF' }, false, 'type de fichier non autorisé'],
  ['export JSON non répertorié', { 'data/export-clients.json': '[]' }, false, 'JSON non répertorié'],
  ['fichier de BLVD Haussmann (non publiée)', { 'assets/blvd-haussmann/v2.webp': 'x' }, false, 'fiche non publiée'],
  ['référence à Charnel Absolu (non publiée)', { 'miels/index.html': '<link rel="canonical" href="https://dar-nur.fr/miels/"><img src="/assets/charnel-absolu/a.webp">' }, false, 'référence à une fiche non publiée'],
  ['clé secrète Supabase', { 'js/x.js': "const k='sb_secret_abcdefghijklmnop';" }, false, 'clé secrète Supabase'],
  ['JWT service_role', { 'js/x.js': `const k='${jwt('service_role')}';` }, false, 'service_role'],
  ['JWT anon accepté', { 'js/x.js': `const k='${jwt('anon')}';` }, true, null],
  ['jeton GitHub', { 'js/x.js': `const t='ghp_${'a'.repeat(36)}';` }, false, 'jeton GitHub'],
  ['catalogue : champ hors liste (prix d’achat)', { 'data/catalogue.json': JSON.stringify({ v: 1, products: [{ id: 1, slug: 'a', name: 'A', category_id: 'miels', prix_achat: 3 }], categories: [{ id: 'miels', active: true }] }) }, false, 'champs hors liste autorisée'],
  ['catalogue tronqué (10 produits)', { 'data/catalogue.json': JSON.stringify({ v: 1, products: Array.from({ length: 10 }, (_, i) => ({ id: i, slug: `s${i}`, name: 'n', category_id: 'miels' })), categories: [{ id: 'miels', active: true }] }) }, false, 'minimum attendu'],
  ['catalogue illisible', { 'data/catalogue.json': '{"v":1,"products":[' }, false, 'illisible'],
  ['sitemap vers une page absente', { 'sitemap.xml': '<urlset><url><loc>https://dar-nur.fr/disparue/</loc></url></urlset>' }, false, 'ne correspond à aucun fichier'],
  ['canonique vers une page absente', { 'cgv.html': '<link rel="canonical" href="https://dar-nur.fr/ailleurs/">' }, false, 'aucun fichier publié'],
  ['fichier obligatoire absent (robots.txt)', { 'robots.txt': null }, false, 'fichier obligatoire absent'],
  ['_config.yml : clé include', { '_config.yml': 'include:\n  - _data\nexclude:\n  - "*.md"\n' }, false, 'clés non gérées'],
  ['fichiers internes écartés comme par Jekyll', { 'docs/a.html': 'x', 'supabase/a.sql': 'x', 'partials/nav.html': 'x', 'mockups/m.html': 'x', 'notes.md': 'x', '.env': 'X=1', 'a.py': 'x', 'b.mjs': 'x', 'server.log': 'x' }, true, d => {
    const fuite = ['docs', 'supabase', 'partials', 'mockups', 'notes.md', '.env', 'a.py', 'b.mjs', 'server.log', 'README.md', 'fiches', 'scripts', 'CNAME', '_config.yml'].filter(f => fs.existsSync(path.join(d, 'dist', f)));
    return fuite.length ? `publiés à tort : ${fuite.join(', ')}` : null;
  }],
];

let echecs = 0;
for (const [nom, modifs, doitReussir, verif, extra = []] of cas) {
  const d = depot(modifs);
  const r = lancer(d, ...extra);
  const sortie = r.stdout + r.stderr;
  let pb = null;
  if (doitReussir && r.status !== 0) pb = `refusé à tort :\n${sortie}`;
  else if (!doitReussir && r.status === 0) pb = 'accepté à tort';
  else if (!doitReussir && verif && !sortie.includes(verif)) pb = `refusé sans le motif attendu « ${verif} » :\n${sortie}`;
  else if (!doitReussir && fs.existsSync(path.join(d, 'dist'))) pb = 'dist/ écrit malgré le refus';
  else if (doitReussir && typeof verif === 'function') pb = verif(d);
  console.log(`${pb ? '✘' : '✔'} ${nom}${pb ? ' — ' + pb : ''}`);
  if (pb) echecs++;
  fs.rmSync(d, { recursive: true, force: true });
}
// Arbre modifié : un fichier suivi changé après le commit est refusé.
{
  const d = depot();
  fs.appendFileSync(path.join(d, 'index.html'), '<!-- modif locale -->');
  const r = lancer(d);
  const ok = r.status !== 0 && (r.stdout + r.stderr).includes('arbre de travail modifié');
  console.log(`${ok ? '✔' : '✘'} fichier suivi modifié non commité`);
  if (!ok) echecs++;
  fs.rmSync(d, { recursive: true, force: true });
}
// Configuration Wrangler : wrangler fait hériter « routes » aux environnements.
// Seule la production (niveau racine) porte la route dar-nur.fr ; preprod et
// recette doivent déclarer "routes": [] explicitement.
{
  const brut = fs.readFileSync(path.join(ICI, 'wrangler.jsonc'), 'utf8');
  const conf = JSON.parse(brut.replace(/^\s*\/\/.*$/gm, ''));
  const prod = (conf.routes || []).map(r => r.pattern).join(',');
  const envs = Object.entries(conf.env || {}).filter(([, e]) => !Array.isArray(e.routes) || e.routes.length);
  const ok = prod === 'dar-nur.fr/*' && !envs.length;
  console.log(`${ok ? '✔' : '✘'} wrangler.jsonc : route dar-nur.fr/* en production seule${envs.length ? ' — sans "routes": [] : ' + envs.map(([n]) => n).join(', ') : ''}`);
  if (!ok) echecs++;
}
console.log(echecs ? `\n${echecs} cas en échec.` : `\nTous les cas passent (${cas.length + 2}).`);
process.exit(echecs ? 1 : 0);
