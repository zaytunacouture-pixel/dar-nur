#!/usr/bin/env node
// Dernier maillon de scripts/regenerer-site.sh : garantit qu'aucune page publiée
// ne fait charger une image depuis Supabase quand une copie locale existe
// (assets/catalogue/, voir scripts/lib/images-catalogue.mjs).
//
// Les générateurs lisent déjà des chemins locaux dans data/catalogue.json ; ce
// passage rattrape tout le reste : pages publiées avant le plan B, contenus
// éditoriaux (fiches/), index de recherche, et tout futur gabarit qui
// recopierait une URL Supabase brute. Une image du bucket sans copie locale y est
// d'abord copiée (une fois, si Supabase répond).
//
//   content="…"  (og:image, twitter:image) → URL absolue https://dar-nur.fr/…
//   partout ailleurs                        → chemin depuis la racine /assets/…
//
// Remplacement provisoire réversible : une image du bucket introuvable en local
// (ex. visuel d'en-tête écrit à la main dont l'original n'a jamais été copié)
// peut être remplacée par une autre image authentique, en gardant l'objet
// d'origine dans l'attribut data-image-origine :
//   <img src="/assets/catalogue/…-1080.webp" data-image-origine="products/x/y.webp">
// Tant que Supabase répond, l'original est copié ; dès que sa copie existe, ce
// script remet l'image d'origine (src / content) et retire l'attribut.
//
// Option --verifier : n'écrit rien, liste les URL Supabase d'images restantes et
// sort en erreur s'il en reste une qui a pourtant une copie locale.
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localiser, lireManifest, ecrireManifest, cheminLocal, copierObjets, copieComplete } from './lib/images-catalogue.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const RE_ORIGINE = /<(?:img|meta|source)\b[^>]*\bdata-image-origine="([^"]+)"[^>]*>/g;
const SITE = 'https://dar-nur.fr/';
const VERIFIER = process.argv.includes('--verifier');

// Dossiers jamais publiés (voir _config.yml) ou étrangers au site statique.
const EXCLUS = new Set(['.git', '.github', 'node_modules', 'site', 'scripts', 'docs', 'supabase', 'sauvegardes', 'mockups', 'partials', 'backups', 'scratch', 'design_handoff_accueil', 'design_handoff_collections']);
const EXTENSIONS = /\.(html|json|js|xml|css)$/i;
const RE_URL = /https:\/\/[a-z0-9]+\.supabase\.co\/storage\/v1\/object\/public\/product-images\/[^"'\s)<>?#]+/gi;

async function* fichiers(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') && e.name !== '.') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (!EXCLUS.has(e.name)) yield* fichiers(p); }
    else if (EXTENSIONS.test(e.name)) yield p;
  }
}

function remplacer(texte, manifest, restantes) {
  return texte.replace(RE_URL, (url, pos) => {
    const local = localiser(url, manifest);
    if (!local) { restantes.add(url); return url; }
    return texte.slice(Math.max(0, pos - 9), pos) === 'content="' ? SITE + local : '/' + local;
  });
}

// L'index de recherche stocke les images du bucket relatives à imgBase.
function remplacerIndexRecherche(texte, manifest) {
  const index = JSON.parse(texte);
  let change = false;
  for (const item of index.items || []) {
    if (!item.i || item.i.startsWith('/') || /^https?:/i.test(item.i)) continue;
    if (manifest[item.i]) { item.i = '/' + cheminLocal(item.i); change = true; }
  }
  if (!change) return texte;
  // Même mise en forme que scripts/generate-search-index.mjs (une ligne par produit).
  const head = JSON.stringify({ v: index.v, imgBase: index.imgBase, cats: index.cats });
  return head.slice(0, -1) + ',"items":[\n' + index.items.map(i => '  ' + JSON.stringify(i)).join(',\n') + '\n]}\n';
}

// Remet l'image d'origine d'un remplacement provisoire dont l'original a
// désormais une copie locale.
function restaurerOrigines(texte, manifest, enAttente) {
  return texte.replace(RE_ORIGINE, (balise, objet) => {
    if (!manifest[objet] || !copieComplete(objet)) { enAttente.add(objet); return balise; }
    return balise
      .replace(/\ssrc="[^"]*"/, ` src="/${cheminLocal(objet)}"`)
      .replace(/\scontent="[^"]*"/, ` content="${SITE}${cheminLocal(objet)}"`)
      .replace(/\sdata-image-origine="[^"]*"/, '');
  });
}

async function urlBucket() {
  const config = await readFile(join(ROOT, 'js/config.js'), 'utf8');
  const m = config.match(/SUPABASE_URL\s*=\s*'([^']+)'/);
  return m ? `${m[1]}/storage/v1/object/public/product-images/` : null;
}

async function* publies() {
  for await (const f of fichiers(ROOT)) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    if (rel === 'assets/catalogue/manifest.json' || rel === 'data/catalogue.json') continue;
    yield [f, rel, await readFile(f, 'utf8')];
  }
}

const manifest = await lireManifest();

// Images du bucket présentes dans une page sans être dans la base (ex. visuel
// d'en-tête écrit à la main) : copiées une fois comme les autres.
if (!VERIFIER) {
  const urls = new Set();
  const bucket = await urlBucket();
  for await (const [, , texte] of publies()) {
    for (const u of texte.match(RE_URL) || []) urls.add(u);
    if (bucket) for (const [, objet] of texte.matchAll(RE_ORIGINE)) urls.add(bucket + objet);
  }
  const avant = JSON.stringify(manifest);
  await copierObjets([...urls], manifest);
  if (JSON.stringify(manifest) !== avant) await ecrireManifest(manifest);
}

const restantes = new Set(), enAttente = new Set();
let modifies = 0, remplaceesCopiables = 0;
for await (const [f, rel, avant] of publies()) {
  let apres = rel === 'data/search-index.json' ? remplacerIndexRecherche(avant, manifest) : avant;
  apres = restaurerOrigines(apres, manifest, enAttente);
  apres = remplacer(apres, manifest, restantes);
  if (apres === avant) continue;
  modifies++;
  remplaceesCopiables += (avant.match(RE_URL) || []).length - (apres.match(RE_URL) || []).length;
  if (!VERIFIER) await writeFile(f, apres);
}

if (VERIFIER) {
  if (modifies) {
    console.error(`::error::${remplaceesCopiables} URL Supabase d'image ont une copie locale mais sont encore publiées (${modifies} fichier(s)). Lancer « node scripts/localiser-images.mjs ».`);
    process.exit(1);
  }
  console.log(`Aucune image publiée depuis Supabase alors qu'une copie locale existe.${restantes.size ? ` ${restantes.size} objet(s) sans copie locale : ${[...restantes].map(u => u.split('/product-images/')[1]).join(', ')}` : ''}`);
} else {
  console.log(`Images localisées : ${remplaceesCopiables} URL remplacées dans ${modifies} fichier(s).`);
  if (enAttente.size) console.log(`::notice::${enAttente.size} image(s) d'origine encore remplacée(s) provisoirement (data-image-origine) : ${[...enAttente].join(', ')}`);
  if (restantes.size) console.log(`::warning::${restantes.size} objet(s) Supabase sans copie locale, laissés tels quels : ${[...restantes].map(u => u.split('/product-images/')[1]).join(', ')}`);
}
