#!/usr/bin/env node
// Banc de routage HTTP d'un déploiement Cloudflare (émulateur local `wrangler dev`,
// préproduction workers.dev, puis production) comparé à dist/ :
//   - chaque fichier de dist/ répond 200 avec un contenu identique octet pour octet
//     et le bon Content-Type ;
//   - chaque fichier suivi écarté de la publication répond 404 ;
//   - les 257 URL du sitemap répondent 200 sans redirection ;
//   - formes d'URL de GitHub Pages : /dossier → 301 /dossier/, /dossier/ et
//     /dossier/index.html → 200, /page et /page.html → 200, URL inconnue → 404
//     avec la page 404 ;
//   - en-tête noindex présent en préproduction, absent en production ;
//   - option --reference <url> : mêmes statuts et redirections que la référence
//     (GitHub Pages) sur un échantillon de formes d'URL.
// N'appelle que l'hôte testé (et la référence si demandée) ; aucun appel à Supabase.
//
// Usage : node scripts/cloudflare/test-routage.mjs <base> [--preprod] [--reference https://dar-nur.fr] [--rapport fichier.json]

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ICI = path.dirname(fileURLToPath(import.meta.url));
const RACINE = path.resolve(ICI, '..', '..');
const DIST = path.join(RACINE, 'dist');
const args = process.argv.slice(2);
const BASE = (args[0] || '').replace(/\/$/, '');
const opt = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const PREPROD = args.includes('--preprod');
const REFERENCE = opt('--reference');
const RAPPORT = opt('--rapport');
if (!/^https?:\/\//.test(BASE)) { console.error('Usage : test-routage.mjs <base> [--preprod] [--reference url]'); process.exit(2); }

const TYPES = { html: 'text/html', css: 'text/css', js: 'javascript', json: 'application/json', xml: 'xml', txt: 'text/plain', ico: 'icon', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml', woff2: 'font/woff2', woff: 'font/woff', gif: 'image/gif', avif: 'image/avif' };
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const enc = p => '/' + p.split('/').map(encodeURIComponent).join('/');
const fichiersDist = fs.readdirSync(DIST, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile()).map(e => path.relative(DIST, path.join(e.parentPath ?? e.path, e.name)).replace(/\\/g, '/'))
  .filter(f => !['_redirects', '_headers'].includes(f)).sort();
const publies = new Set(fichiersDist);
const ecartes = execFileSync('git', ['-C', RACINE, 'ls-files'], { encoding: 'utf8' }).split('\n').filter(f => f && !publies.has(f));
const page404 = sha(fs.readFileSync(path.join(DIST, '404.html')));

const ecarts = [];
const compte = { requetes: 0 };
async function get(url, methode = 'GET') {
  compte.requetes++;
  for (let essai = 0; ; essai++) {
    try {
      const r = await fetch(url, { redirect: 'manual', method: methode, headers: { 'user-agent': 'dar-nur-test-routage' } });
      const corps = methode === 'GET' ? Buffer.from(await r.arrayBuffer()) : Buffer.alloc(0);
      return { status: r.status, location: r.headers.get('location'), type: r.headers.get('content-type') || '', robots: r.headers.get('x-robots-tag'), corps };
    } catch (e) { if (essai >= 2) return { status: 'ERR ' + e.message, corps: Buffer.alloc(0) }; }
  }
}
const chemin = loc => loc ? new URL(loc, BASE + '/').pathname + new URL(loc, BASE + '/').search : null;
async function parLots(liste, f, n = 16) { for (let i = 0; i < liste.length; i += n) await Promise.all(liste.slice(i, i + n).map(f)); }

// 1. Fichiers publiés : 200, contenu identique, type.
let identiques = 0;
await parLots(fichiersDist.filter(f => f !== '404.html'), async f => {
  const r = await get(BASE + enc(f));
  if (r.status !== 200) return ecarts.push(`${f} : ${r.status} au lieu de 200${r.location ? ' → ' + r.location : ''}`);
  if (sha(r.corps) !== sha(fs.readFileSync(path.join(DIST, f)))) return ecarts.push(`${f} : contenu servi différent de dist/`);
  const e = (f.match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
  if (TYPES[e] && !r.type.includes(TYPES[e])) ecarts.push(`${f} : Content-Type « ${r.type} »`);
  if (PREPROD ? !/noindex/.test(r.robots || '') : r.robots) ecarts.push(`${f} : X-Robots-Tag « ${r.robots} »`);
  identiques++;
});
// 2. Fichiers écartés, fichiers de configuration Cloudflare : 404.
let refuses = 0;
await parLots([...ecartes, '_redirects', '_headers'], async f => {
  const r = await get(BASE + enc(f));
  if (r.status !== 404) ecarts.push(`${f} (non publié) : ${r.status} au lieu de 404`); else refuses++;
});
// 3. Sitemap.
const locs = [...fs.readFileSync(path.join(DIST, 'sitemap.xml'), 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => new URL(m[1]).pathname);
let sitemapOk = 0;
await parLots(locs, async p => { const r = await get(BASE + p); if (r.status === 200) sitemapOk++; else ecarts.push(`sitemap ${p} : ${r.status}${r.location ? ' → ' + r.location : ''}`); });
// 4. Formes d'URL.
const dossiers = fichiersDist.filter(f => f.endsWith('/index.html')).map(f => f.slice(0, -'index.html'.length));
const pages = fichiersDist.filter(f => f.endsWith('.html') && !f.endsWith('index.html') && f !== '404.html');
let formes = 0;
await parLots(dossiers, async d => {
  const sans = await get(BASE + enc(d.slice(0, -1)));
  if (sans.status !== 301 || chemin(sans.location) !== enc(d)) ecarts.push(`/${d.slice(0, -1)} : ${sans.status} → ${sans.location} (attendu 301 → ${enc(d)})`);
  const avec = await get(BASE + enc(d));
  if (avec.status !== 200 || sha(avec.corps) !== sha(fs.readFileSync(path.join(DIST, d, 'index.html')))) ecarts.push(`/${d} : ${avec.status} ou contenu différent`);
  formes += 2;
});
await parLots(pages, async f => {
  const r = await get(BASE + enc(f.slice(0, -5)));
  if (r.status !== 200 || sha(r.corps) !== sha(fs.readFileSync(path.join(DIST, f)))) ecarts.push(`/${f.slice(0, -5)} : ${r.status} (attendu 200, contenu de ${f})`);
  formes++;
});
const speciaux = [
  ['/', 200], ['/index.html', 200], ['/miels/?x=1', 200], ['/miels?x=1', 301, '/miels/?x=1'],
  ['/inexistant-zz', 404, null, true], ['/inexistant-zz/', 404, null, true], ['/MIELS/', 404, null, true],
  ['/miels/inexistant.webp', 404, null, true], ['/assets/', 404, null, true],
];
for (const [p, st, loc, est404] of speciaux) {
  const r = await get(BASE + p);
  if (r.status !== st) ecarts.push(`${p} : ${r.status} au lieu de ${st}`);
  if (loc && chemin(r.location) !== loc) ecarts.push(`${p} : redirige vers ${r.location} au lieu de ${loc}`);
  if (est404 && sha(r.corps) !== page404) ecarts.push(`${p} : corps différent de 404.html`);
  if (est404 && !r.type.includes('text/html')) ecarts.push(`${p} : 404 servi en « ${r.type} »`);
  formes++;
}
// 5. Comparaison avec la référence (GitHub Pages), échantillon de formes.
const comparaison = [];
if (REFERENCE) {
  const echantillon = ['/', '/index.html', '/miels', '/miels/', '/miels/index.html', '/cgv', '/cgv.html', '/mentions-legales.html', '/confidentialite.html', '/admin.html', '/admin',
    '/miel-nigelle', '/miel-nigelle/', '/miel-nigelle/index.html', '/parfums/maison-fragranza', '/parfums/maison-fragranza/', '/coeur-blanc/', '/santal-gourmand/', '/rosa-vento/',
    '/data/catalogue.json', '/robots.txt', '/sitemap.xml', '/inexistant-zz', '/inexistant-zz/', '/README.md', '/scripts/regenerer-site.sh', '/_config.yml',
    '/fiches/_data/coeur-blanc.json', '/fiches/premium/_sections/film.html', '/parfums/_brand_template.html', '/CNAME', '/audit_packs.js', '/server.log', '/data/nav.config.json',
    '/favicon.ico', '/js/cart.js', '/miels/?x=1', '/miels?x=1', '/MIELS/', '/dn-bakhour-0'];
  for (const p of echantillon) {
    const [a, b] = await Promise.all([get(BASE + p, 'HEAD'), get(REFERENCE.replace(/\/$/, '') + p, 'HEAD')]);
    const la = a.location && new URL(a.location, BASE + '/'), lb = b.location && new URL(b.location, REFERENCE);
    const meme = a.status === b.status && (la ? la.pathname + la.search : '') === (lb ? lb.pathname + lb.search : '');
    comparaison.push({ chemin: p, cloudflare: `${a.status}${la ? ' → ' + la.pathname + la.search : ''}`, reference: `${b.status}${lb ? ' → ' + lb.pathname + lb.search : ''}`, identique: meme });
    if (!meme) ecarts.push(`référence ${p} : Cloudflare ${a.status} ${a.location || ''} / GitHub Pages ${b.status} ${b.location || ''}`);
  }
}

const bilan = {
  base: BASE, preprod: PREPROD, requetes: compte.requetes,
  fichiers_identiques: `${identiques}/${fichiersDist.length - 1}`, ecartes_404: `${refuses}/${ecartes.length + 2}`,
  sitemap_200: `${sitemapOk}/${locs.length}`, formes_url_verifiees: formes, comparaison_reference: comparaison, ecarts,
};
if (RAPPORT) fs.writeFileSync(RAPPORT, JSON.stringify(bilan, null, 1));
console.log(`Base ${BASE}${PREPROD ? ' (préproduction)' : ''} — ${compte.requetes} requêtes`);
console.log(`  fichiers publiés identiques à dist/ : ${bilan.fichiers_identiques}`);
console.log(`  fichiers non publiés en 404       : ${bilan.ecartes_404}`);
console.log(`  URL du sitemap en 200             : ${bilan.sitemap_200}`);
console.log(`  formes d'URL vérifiées            : ${formes}`);
if (REFERENCE) console.log(`  identiques à ${REFERENCE}        : ${comparaison.filter(c => c.identique).length}/${comparaison.length}`);
console.log(ecarts.length ? `✘ ${ecarts.length} écart(s) :\n  ` + ecarts.slice(0, 40).join('\n  ') : '✔ aucun écart');
process.exit(ecarts.length ? 1 : 0);
