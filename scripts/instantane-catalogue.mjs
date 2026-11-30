#!/usr/bin/env node
// Lit le catalogue public dans Supabase UNE fois et écrit data/catalogue.json,
// partagé par les générateurs (scripts/lib/catalogue.mjs) et par le site
// (index.html). Premier maillon de scripts/regenerer-site.sh.
//
//   1. 4 requêtes : products (+ product_variants), categories, brands, offers
//      (+ offer_products), mêmes filtres et même ordre qu'avant ;
//   2. chaque image du bucket encore sans copie locale est téléchargée une fois,
//      convertie (scripts/lib/images-catalogue.mjs) et ajoutée au dépôt ;
//   3. les URL Supabase de l'instantané sont remplacées par les copies locales.
//      Un logo de marque sans copie locale est retiré (image_url = null) : les
//      générateurs affichent alors le premier parfum de la marque, jamais un
//      logo cassé ni un appel à Supabase.
//
// Résilience : si Supabase ne répond pas (panne, quota, 402…), l'instantané
// précédent est conservé tel quel et la commande réussit avec un avertissement.
// Sans instantané précédent, elle échoue (rien à publier).
//
// Le fichier n'est réécrit que si les données changent : une régénération sans
// changement ne produit aucun commit.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { FICHIER } from './lib/catalogue.mjs';
import { objetSupabase, localiser, lireManifest, ecrireManifest, copierObjets } from './lib/images-catalogue.mjs';

const CONFIG_PATH = fileURLToPath(new URL('../js/config.js', import.meta.url));

function log(msg) { console.log(msg); }

async function identifiants() {
  const raw = await readFile(CONFIG_PATH, 'utf8');
  const url = raw.match(/SUPABASE_URL\s*=\s*'([^']+)'/);
  const key = raw.match(/SUPABASE_ANON\s*=\s*'([^']+)'/);
  if (!url || !key) throw new Error('Impossible de lire SUPABASE_URL/SUPABASE_ANON depuis js/config.js');
  // DN_SUPABASE_URL : uniquement pour les essais hors ligne (faux PostgREST local).
  return { url: process.env.DN_SUPABASE_URL || url[1], key: key[1] };
}

// Pagination par en-tête Range : PostgREST plafonne chaque réponse à 1000 lignes.
const PAGE = 1000;
async function lire(creds, chemin) {
  const lignes = [];
  for (let debut = 0; ; debut += PAGE) {
    const res = await fetch(`${creds.url}/rest/v1/${chemin}`, {
      headers: { apikey: creds.key, Authorization: `Bearer ${creds.key}`, Range: `${debut}-${debut + PAGE - 1}` },
    });
    if (!res.ok && res.status !== 206) throw new Error(`Supabase a répondu ${res.status} ${res.statusText} (${chemin.split('?')[0]})`);
    const page = await res.json();
    lignes.push(...page);
    if (page.length < PAGE) return lignes;
  }
}

async function lireSupabase(creds) {
  const [products, categories, brands, offers] = await Promise.all([
    lire(creds, 'products?select=*,product_variants(*)&active=eq.true&order=sort_order.asc,created_at.asc,slug.asc'),
    lire(creds, 'categories?select=*&order=sort_order.asc,id.asc'),
    lire(creds, 'brands?select=*&active=eq.true&order=sort_order.asc,name.asc'),
    lire(creds, 'offers?select=*,offer_products(*)&active=eq.true&order=sort_order.asc'),
  ]);
  if (!products.length) throw new Error('aucun produit actif renvoyé');
  return { products, categories, brands, offers };
}

function urlsImages(d) {
  const urls = [];
  for (const p of d.products) {
    urls.push(...(p.images || []));
    for (const v of p.product_variants || []) urls.push(...(v.images || []));
  }
  for (const b of d.brands) urls.push(b.image_url);
  for (const o of d.offers) urls.push(o.image);
  return urls.filter(Boolean);
}

function localiserListe(liste, manifest) {
  return Array.isArray(liste) ? liste.map(u => localiser(u, manifest) || u) : liste;
}

function localiserCatalogue(d, manifest) {
  return {
    products: d.products.map(p => ({
      ...p,
      images: localiserListe(p.images, manifest),
      product_variants: (p.product_variants || []).map(v => ({ ...v, images: localiserListe(v.images, manifest) })),
    })),
    categories: d.categories,
    brands: d.brands.map(b => ({
      ...b,
      image_url: objetSupabase(b.image_url) ? localiser(b.image_url, manifest) : b.image_url,
    })),
    offers: d.offers.map(o => ({ ...o, image: localiser(o.image, manifest) || o.image })),
  };
}

async function main() {
  let precedent = null;
  try { precedent = JSON.parse(await readFile(FICHIER, 'utf8')); } catch { /* premier passage */ }

  let donnees, depuisSupabase = true;
  try {
    donnees = await lireSupabase(await identifiants());
    log(`Supabase : ${donnees.products.length} produits actifs, ${donnees.categories.length} catégories, ${donnees.brands.length} marques, ${donnees.offers.length} offres.`);
  } catch (e) {
    if (!precedent) {
      console.error(`::error::Supabase injoignable (${e.message}) et aucun instantané précédent : abandon.`);
      process.exit(1);
    }
    log(`::warning::Supabase injoignable (${e.message}) : l’instantané du ${precedent.genere_le} est conservé.`);
    donnees = precedent;
    depuisSupabase = false;
  }

  const manifest = await lireManifest();
  const avant = JSON.stringify(manifest);
  if (depuisSupabase) await copierObjets(urlsImages(donnees), manifest, log);
  if (JSON.stringify(manifest) !== avant) await ecrireManifest(manifest);

  const local = localiserCatalogue(donnees, manifest);
  const restantes = urlsImages(local).filter(objetSupabase);
  if (restantes.length) log(`::warning::${restantes.length} image(s) encore servies par Supabase (copie impossible pour l’instant).`);

  if (precedent && JSON.stringify(localiserCatalogue(precedent, manifest)) === JSON.stringify(local)) {
    log('Catalogue identique à l’instantané précédent : data/catalogue.json inchangé.');
    return;
  }
  const sortie = { v: 1, genere_le: depuisSupabase ? new Date().toISOString() : precedent.genere_le, ...local };
  await writeFile(FICHIER, JSON.stringify(sortie) + '\n');
  log(`data/catalogue.json écrit (${Math.round(JSON.stringify(sortie).length / 1024)} Ko).`);
}

main().catch(e => { console.error(`::error::${e.stack || e.message}`); process.exit(1); });
