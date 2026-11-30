// Instantané partagé du catalogue public : data/catalogue.json.
//
// Avant le 29/11/2026, chacun des 5 générateurs interrogeait Supabase pour son
// compte (≈ 15 lectures de products par régénération) et chaque visiteur
// rechargeait tout le catalogue (≈ 535 Ko) à chaque page. Désormais :
//   1. scripts/instantane-catalogue.mjs lit Supabase UNE fois par régénération
//      (4 requêtes), copie les nouvelles images en local et écrit data/catalogue.json ;
//   2. les générateurs lisent ce fichier via les fonctions ci-dessous ;
//   3. le site (index.html) lit le même fichier, servi par dar-nur.fr.
// Si Supabase ne répond pas, l'instantané précédent est conservé et la
// régénération continue avec lui (mode résilience) au lieu d'échouer.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { champsNonAutorises } from './catalogue-public.mjs';

export const FICHIER = fileURLToPath(new URL('../../data/catalogue.json', import.meta.url));

let cache = null;

export async function lireCatalogue() {
  if (cache) return cache;
  let brut;
  try {
    brut = await readFile(FICHIER, 'utf8');
  } catch {
    throw new Error('data/catalogue.json absent : lancer d’abord « node scripts/instantane-catalogue.mjs ».');
  }
  cache = JSON.parse(brut);
  if (!Array.isArray(cache.products) || !cache.products.length) {
    throw new Error('data/catalogue.json ne contient aucun produit : abandon pour ne pas vider le site.');
  }
  // Le fichier est public : aucun champ hors de la liste autorisée, même ajouté à la main.
  const ecarts = champsNonAutorises(cache);
  if (ecarts.length) {
    throw new Error(`data/catalogue.json contient des champs non autorisés (scripts/lib/catalogue-public.mjs) : ${ecarts.slice(0, 10).join(', ')}`);
  }
  return cache;
}

// Produits actifs, dans l'ordre de la base (sort_order, created_at, slug).
export async function produitsActifs(filtre = () => true) {
  return (await lireCatalogue()).products.filter(p => p.active !== false && filtre(p));
}

// Toutes les catégories (actives ou non), ordre sort_order.
export async function categories() {
  return (await lireCatalogue()).categories || [];
}

// Marques actives, ordre sort_order puis nom.
export async function marquesActives() {
  return ((await lireCatalogue()).brands || []).filter(b => b.active !== false);
}

// Équivalent de « order=sort_order.asc,slug.asc » (valeurs nulles en dernier,
// comme PostgreSQL en ordre croissant).
export function parOrdreEtSlug(a, b) {
  const sa = a.sort_order ?? Infinity, sb = b.sort_order ?? Infinity;
  if (sa !== sb) return sa - sb;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}
