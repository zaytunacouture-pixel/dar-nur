#!/usr/bin/env node
// Lit le catalogue public dans Supabase UNE fois et écrit data/catalogue.json,
// partagé par les générateurs (scripts/lib/catalogue.mjs) et par le site
// (index.html). Premier maillon de scripts/regenerer-site.sh.
//
//   1. 4 requêtes : products (+ product_variants), categories, brands, offers
//      (+ offer_products), mêmes filtres et même ordre qu'avant, en ne demandant
//      que les champs autorisés (scripts/lib/catalogue-public.mjs) ;
//   2. contrôle de cohérence : une réponse vide, tronquée ou incohérente n'écrase
//      jamais l'instantané précédent ;
//   3. chaque image du bucket encore sans copie locale est téléchargée une fois,
//      convertie (scripts/lib/images-catalogue.mjs) et ajoutée au dépôt ;
//   4. les URL Supabase de l'instantané sont remplacées par les copies locales.
//      Un logo de marque sans copie locale est retiré (image_url = null) : les
//      générateurs affichent alors le premier parfum de la marque, jamais un
//      logo cassé ni un appel à Supabase. Dès que la copie existe, le logo revient.
//
// Dates écrites dans le fichier :
//   donnees_lues_le       lecture Supabase qui a produit ce contenu ;
//   donnees_modifiees_le  dernière modification connue en base (max updated_at) ;
//   genere_le             écriture du fichier.
// Une vérification sans changement ne réécrit pas le fichier (pas de commit ni de
// déploiement inutile) : elle est journalisée dans le résumé du run GitHub Actions.
// Aucune de ces dates ne vaut vérification du stock en temps réel : la
// disponibilité est toujours confirmée avec le client sur WhatsApp.
//
// Résilience :
//   - Supabase injoignable (panne, quota, 402…) : instantané précédent conservé,
//     succès avec avertissement ; sans instantané précédent, échec ;
//   - réponse incohérente : instantané précédent conservé, échec (alerte), rien
//     n'est publié.
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { FICHIER } from './lib/catalogue.mjs';
import { objetSupabase, localiser, lireManifest, ecrireManifest, copierObjets } from './lib/images-catalogue.mjs';
import { SELECT, filtrerPublic, problemesInstantane, champsNonAutorises, derniereModification } from './lib/catalogue-public.mjs';

const CONFIG_PATH = fileURLToPath(new URL('../js/config.js', import.meta.url));

function log(msg) { console.log(msg); }
async function resume(msg) {
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, msg + '\n');
}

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
    if (!Array.isArray(page)) throw new Error(`réponse inattendue (${chemin.split('?')[0]})`);
    lignes.push(...page);
    if (page.length < PAGE) return lignes;
  }
}

async function lireSupabase(creds) {
  const [products, categories, brands, offers] = await Promise.all([
    // Ordre explicite jusque dans les relations imbriquées : deux lectures des mêmes
    // données donnent le même fichier (pas de commit pour un simple ordre différent).
    lire(creds, `products?select=${SELECT.products}&active=eq.true&order=sort_order.asc,created_at.asc,slug.asc&product_variants.order=sort_order.asc,id.asc`),
    lire(creds, `categories?select=${SELECT.categories}&order=sort_order.asc,id.asc`),
    lire(creds, `brands?select=${SELECT.brands}&active=eq.true&order=sort_order.asc,name.asc`),
    lire(creds, `offers?select=${SELECT.offers}&active=eq.true&order=sort_order.asc,id.asc&offer_products.order=sort_order.asc,product_slug.asc`),
  ]);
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

// Un logo retiré faute de copie (image_url = null) est retrouvé dans la base à la
// lecture suivante : seul un instantané tout juste lu le contient encore.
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

async function lirePrecedent() {
  let brut;
  try { brut = await readFile(FICHIER, 'utf8'); } catch { return null; /* premier passage */ }
  try {
    const p = JSON.parse(brut);
    if (!Array.isArray(p.products) || !p.products.length) throw new Error('aucun produit');
    return p;
  } catch (e) {
    log(`::warning::Instantané précédent illisible (${e.message}) : ignoré.`);
    return null;
  }
}

async function main() {
  const precedent = await lirePrecedent();
  const contenuPrecedent = precedent && filtrerPublic(precedent);

  let donnees, modifieesLe = null, depuisSupabase = true;
  try {
    const brut = await lireSupabase(await identifiants());
    modifieesLe = derniereModification(brut);
    donnees = filtrerPublic(brut);
    log(`Supabase : ${donnees.products.length} produits actifs, ${donnees.categories.length} catégories, ${donnees.brands.length} marques, ${donnees.offers.length} offres (dernière modification ${modifieesLe || 'inconnue'}).`);
  } catch (e) {
    if (!precedent) {
      console.error(`::error::Supabase injoignable (${e.message}) et aucun instantané précédent : abandon.`);
      process.exit(1);
    }
    log(`::warning::Supabase injoignable (${e.message}) : l’instantané lu le ${precedent.donnees_lues_le || precedent.genere_le} est conservé.`);
    await resume(`⚠️ Supabase injoignable (${e.message}) : catalogue du ${precedent.donnees_lues_le || precedent.genere_le} conservé.`);
    donnees = contenuPrecedent;
    depuisSupabase = false;
  }

  if (depuisSupabase) {
    const pb = problemesInstantane(donnees, contenuPrecedent);
    if (pb.length) {
      console.error(`::error::Réponse Supabase refusée (${pb.join(' ; ')}) : data/catalogue.json ${precedent ? 'conservé' : 'non créé'}, rien n’est publié.`);
      await resume(`❌ Réponse Supabase refusée : ${pb.join(' ; ')}. Catalogue précédent conservé.`);
      process.exit(1);
    }
  }

  const manifest = await lireManifest();
  const avant = JSON.stringify(manifest);
  if (depuisSupabase) await copierObjets(urlsImages(donnees), manifest, log);
  if (JSON.stringify(manifest) !== avant) await ecrireManifest(manifest);

  const local = localiserCatalogue(donnees, manifest);
  const restantes = urlsImages(local).filter(objetSupabase);
  if (restantes.length) log(`::warning::${restantes.length} image(s) encore servies par Supabase (copie impossible pour l’instant).`);

  const maintenant = new Date().toISOString();
  if (contenuPrecedent && JSON.stringify(localiserCatalogue(contenuPrecedent, manifest)) === JSON.stringify(local)) {
    log('Catalogue identique à l’instantané précédent : data/catalogue.json inchangé.');
    if (depuisSupabase) await resume(`✅ Catalogue vérifié auprès de Supabase le ${maintenant} : inchangé depuis la lecture du ${precedent.donnees_lues_le || precedent.genere_le}.`);
    return;
  }

  const sortie = {
    v: 1,
    source: depuisSupabase ? 'supabase-rest' : precedent.source,
    donnees_lues_le: depuisSupabase ? maintenant : precedent.donnees_lues_le,
    donnees_modifiees_le: depuisSupabase ? modifieesLe : precedent.donnees_modifiees_le,
    genere_le: maintenant,
    ...local,
  };
  const ecarts = champsNonAutorises(sortie);
  if (ecarts.length) throw new Error(`champs non autorisés dans l’instantané : ${ecarts.slice(0, 10).join(', ')}`);
  await writeFile(FICHIER, JSON.stringify(sortie) + '\n');
  log(`data/catalogue.json écrit (${Math.round(JSON.stringify(sortie).length / 1024)} Ko).`);
  if (depuisSupabase) await resume(`✅ Catalogue relu auprès de Supabase le ${maintenant} et mis à jour.`);
}

main().catch(e => { console.error(`::error::${e.stack || e.message}`); process.exit(1); });
