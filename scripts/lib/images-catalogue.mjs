// Copies locales des images du catalogue (plan B, incident Supabase du 29/11/2026).
//
// Toute image envoyée par admin.html vit dans le bucket Supabase « product-images ».
// Le servir directement aux visiteurs consomme le quota « cached egress » du plan
// Free (5 Go/mois, dépassé le 29/11/2026). Chaque objet utilisé est donc copié une
// fois dans le dépôt, converti en WebP en deux tailles, puis les pages pointent vers
// ces copies :
//   assets/catalogue/<chemin de l'objet sans extension>-1080.webp  (affichage)
//   assets/catalogue/<chemin de l'objet sans extension>-160.webp   (vignette)
// La base n'est jamais modifiée : products.images garde les URL Supabase.
//
// assets/catalogue/manifest.json : { "<objet>": { "etag": "<md5 Supabase>", "w": .., "h": .. } }
// L'eTag permet de savoir si un objet remplacé sous le même nom doit être recopié.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const DOSSIER = 'assets/catalogue';
const MANIFEST = join(ROOT, DOSSIER, 'manifest.json');
export const TAILLES = { affichage: 1080, vignette: 160 };

// URL publique d'un objet du bucket, quel que soit le projet Supabase.
const RE_OBJET = /^https:\/\/[a-z0-9]+\.supabase\.co\/storage\/v1\/object\/public\/product-images\/([^?#]+)/i;

export function objetSupabase(url) {
  const m = typeof url === 'string' && url.match(RE_OBJET);
  return m ? decodeURIComponent(m[1]) : null;
}

export function cheminLocal(objet, taille = TAILLES.affichage) {
  return `${DOSSIER}/${objet.replace(/\.[a-z0-9]+$/i, '')}-${taille}.webp`;
}

export async function lireManifest() {
  try { return JSON.parse(await readFile(MANIFEST, 'utf8')); } catch { return {}; }
}

export async function ecrireManifest(manifest) {
  const trie = Object.fromEntries(Object.keys(manifest).sort().map(k => [k, manifest[k]]));
  await mkdir(dirname(MANIFEST), { recursive: true });
  await writeFile(MANIFEST, JSON.stringify(trie, null, 1) + '\n');
}

// URL Supabase → chemin local relatif à la racine du site (même convention que les
// images déjà versionnées, ex. « assets/produits-fournisseur/... »), ou null si
// l'objet n'a pas (encore) de copie locale.
export function localiser(url, manifest, taille = TAILLES.affichage) {
  const objet = objetSupabase(url);
  if (!objet || !manifest[objet]) return null;
  return cheminLocal(objet, taille);
}

// sharp n'est pas une dépendance du site public : en CI il est installé hors du
// dépôt (DN_OUTILS, voir regenerate-product-pages.yml) ; en local on réutilise
// celui du chantier Astro (site/node_modules).
export function chargerSharp() {
  const candidats = [process.env.DN_OUTILS, join(ROOT, 'site')].filter(Boolean);
  for (const dir of candidats) {
    try { return createRequire(join(dir, 'noop.js'))('sharp'); } catch { /* candidat suivant */ }
  }
  return null;
}

// Convertit un original (JPEG, PNG, WebP…) et écrit les deux tailles. Jamais
// d'agrandissement, transparence conservée (logos PNG), orientation EXIF appliquée.
// Affichage : grand côté ≤ 1080 px. Vignette : PETIT côté = 160 px, car la galerie
// la recadre en carré de 72 px (2× sur écran haute densité = 144 px).
export async function convertirEtEcrire(sharp, objet, original, etag, manifest) {
  const meta = await sharp(original).metadata();
  for (const taille of Object.values(TAILLES)) {
    const sortie = join(ROOT, cheminLocal(objet, taille));
    await mkdir(dirname(sortie), { recursive: true });
    await sharp(original).rotate()
      .resize({ width: taille, height: taille, fit: taille === TAILLES.vignette ? 'outside' : 'inside', withoutEnlargement: true })
      .webp({ quality: taille === TAILLES.vignette ? 72 : 80, effort: 5 })
      .toFile(sortie);
  }
  manifest[objet] = { etag, w: meta.width, h: meta.height };
}

export function copieComplete(objet) {
  return Object.values(TAILLES).every(t => existsSync(join(ROOT, cheminLocal(objet, t))));
}

// Télécharge (une seule fois) et convertit les objets du bucket encore sans copie
// locale. S'arrête au premier refus de Supabase pour ne pas insister sur un quota
// épuisé : les objets restants seront retentés à la régénération suivante.
// Renvoie le nombre d'objets copiés ; le manifeste passé est complété.
export async function copierObjets(urls, manifest, log = console.log) {
  const manquants = [...new Map(urls.map(u => [objetSupabase(u), u]).filter(([o]) => o && (!manifest[o] || !copieComplete(o)))).entries()];
  if (!manquants.length) return 0;
  const sharp = chargerSharp();
  if (!sharp) {
    log(`::warning::${manquants.length} image(s) Supabase sans copie locale et sharp indisponible : elles restent servies par Supabase.`);
    return 0;
  }
  let copiees = 0;
  for (const [objet, url] of manquants) {
    let res;
    try { res = await fetch(url.split(/[?#]/)[0]); }
    catch (e) { // Supabase injoignable (DNS, réseau) : même traitement qu'un refus
      log(`::warning::Image non copiée (${e.message}) : ${objet}. Copie interrompue, nouvel essai à la prochaine régénération.`);
      break;
    }
    if (!res.ok) {
      log(`::warning::Image non copiée (${res.status}) : ${objet}. Copie interrompue, nouvel essai à la prochaine régénération.`);
      break;
    }
    const original = Buffer.from(await res.arrayBuffer());
    await convertirEtEcrire(sharp, objet, original, (res.headers.get('etag') || '').replace(/"/g, ''), manifest);
    copiees++;
    log(`  image copiée : ${objet} (${Math.round(original.length / 1024)} Ko)`);
  }
  return copiees;
}
