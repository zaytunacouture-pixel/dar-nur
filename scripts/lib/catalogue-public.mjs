// Liste explicite des champs publiés dans data/catalogue.json (servi à tous les
// visiteurs par dar-nur.fr) et contrôles avant écriture.
//
// Règle : un champ n'est publié que s'il est lu par le site (index.html,
// js/cart.js, js/search.js) ou par un générateur (scripts/generate-*.mjs,
// scripts/verify-product-pages.mjs). Tout autre champ, actuel ou futur, est
// écarté, même s'il est lisible par la clé anonyme : prix d'achat, marges,
// fournisseurs, notes internes, colonnes ajoutées plus tard en base…
//
// Ajouter un champ ici = le rendre public. Le faire seulement pour un champ
// qu'une page affiche réellement.
//
// Écartés volontairement (non lus par le site) : products.featured,
// updated_at, created_at, replaced_by_product_id, net_quantity, net_unit,
// seo_title, seo_description, size_guide_id ; product_variants.product_id, sku,
// created_at, updated_at ; categories.created_at ; brands.created_at ;
// offers.created_at, updated_at ; offer_products.offer_id, product_id,
// variant_id, quantity.
export const CHAMPS_PUBLICS = {
  products: [
    'id', 'slug', 'category_id', 'name', 'tagline', 'description', 'benefits', 'benefits_label',
    'composition', 'provenance', 'usage_advice', 'precautions', 'weight', 'volume',
    'price_value', 'variant_axes', 'images', 'accordions', 'active', 'sort_order',
    'coming_soon', 'brand', 'brand_slug', 'gift_idea', 'gift_for_him', 'gift_for_her',
    'status', 'availability',
  ],
  product_variants: ['id', 'name', 'options', 'price', 'images', 'active', 'sort_order'],
  categories: ['id', 'label', 'filter_label', 'sort_order', 'active'],
  brands: ['id', 'name', 'description', 'image_url', 'sort_order', 'active'],
  offers: [
    'id', 'type', 'title', 'description', 'image', 'normal_price', 'promo_price', 'badge',
    'starts_at', 'ends_at', 'active', 'sort_order',
  ],
  offer_products: ['product_slug', 'sort_order'],
};

// Clés de premier niveau du fichier publié.
export const CLES_FICHIER = ['v', 'source', 'donnees_lues_le', 'donnees_modifiees_le', 'genere_le', 'products', 'categories', 'brands', 'offers'];

const garder = (ligne, champs) => Object.fromEntries(champs.filter(c => c in ligne).map(c => [c, ligne[c]]));

// Ne garde que les champs autorisés (lignes et relations imbriquées).
export function filtrerPublic(d) {
  const C = CHAMPS_PUBLICS;
  return {
    products: d.products.map(p => ({
      ...garder(p, C.products),
      product_variants: (p.product_variants || []).map(v => garder(v, C.product_variants)),
    })),
    categories: (d.categories || []).map(c => garder(c, C.categories)),
    brands: (d.brands || []).map(b => garder(b, C.brands)),
    offers: (d.offers || []).map(o => ({
      ...garder(o, C.offers),
      offer_products: (o.offer_products || []).map(op => garder(op, C.offer_products)),
    })),
  };
}

// Paramètre « select » PostgREST : on ne demande à Supabase que ces champs
// (moins de bande passante, et rien d'autre ne peut entrer dans le fichier),
// plus updated_at, lu pour dater la fraîcheur des données puis écarté par
// filtrerPublic().
const avecDate = champs => [...champs, 'updated_at'].join(',');
export const SELECT = {
  products: `${avecDate(CHAMPS_PUBLICS.products)},product_variants(${avecDate(CHAMPS_PUBLICS.product_variants)})`,
  categories: CHAMPS_PUBLICS.categories.join(','),
  brands: CHAMPS_PUBLICS.brands.join(','),
  offers: `${avecDate(CHAMPS_PUBLICS.offers)},offer_products(${CHAMPS_PUBLICS.offer_products.join(',')})`,
};

// Liste des écarts à la liste autorisée (vide si le fichier est conforme).
export function champsNonAutorises(fichier) {
  const ecarts = [];
  const verifier = (lignes, champs, ou, imbrique) => (lignes || []).forEach((l, i) => {
    for (const k of Object.keys(l)) if (!champs.includes(k) && k !== imbrique) ecarts.push(`${ou}[${i}].${k}`);
  });
  for (const k of Object.keys(fichier)) if (!CLES_FICHIER.includes(k)) ecarts.push(k);
  const C = CHAMPS_PUBLICS;
  verifier(fichier.products, C.products, 'products', 'product_variants');
  (fichier.products || []).forEach((p, i) => verifier(p.product_variants, C.product_variants, `products[${i}].product_variants`));
  verifier(fichier.categories, C.categories, 'categories');
  verifier(fichier.brands, C.brands, 'brands');
  verifier(fichier.offers, C.offers, 'offers', 'offer_products');
  (fichier.offers || []).forEach((o, i) => verifier(o.offer_products, C.offer_products, `offers[${i}].offer_products`));
  return ecarts;
}

// Contrôle de cohérence avant d'écrire un nouvel instantané. Renvoie la liste
// des problèmes (vide = acceptable). Un instantané refusé n'écrase jamais le
// précédent.
//   - au moins un produit, une catégorie active ;
//   - chaque produit a slug, nom, catégorie ; slugs uniques ;
//   - pas d'effondrement brutal par rapport à l'instantané précédent (moins de
//     la moitié des produits, ou plus aucune offre / marque d'un coup) : signe
//     d'une réponse tronquée plutôt que d'une vraie décision commerciale.
export function problemesInstantane(nouveau, precedent) {
  const pb = [];
  const P = nouveau.products || [];
  if (!P.length) pb.push('aucun produit');
  if (!(nouveau.categories || []).some(c => c.active !== false)) pb.push('aucune catégorie active');
  const vus = new Set();
  for (const p of P) {
    if (!p.slug || !p.name || !p.category_id) pb.push(`produit incomplet : ${p.slug || p.id || '?'}`);
    if (vus.has(p.slug)) pb.push(`slug en double : ${p.slug}`);
    vus.add(p.slug);
    if (p.price_value != null && !Number.isFinite(Number(p.price_value))) pb.push(`prix illisible : ${p.slug}`);
  }
  if (precedent) {
    const avant = (precedent.products || []).length;
    if (avant && P.length < avant / 2) pb.push(`produits : ${P.length} au lieu de ${avant} (plus de la moitié disparaît)`);
    if ((precedent.brands || []).length && !(nouveau.brands || []).length) pb.push('toutes les marques disparaissent');
    if ((precedent.offers || []).length && !(nouveau.offers || []).length && (precedent.offers || []).length > 1) pb.push('toutes les offres disparaissent');
  }
  return pb;
}

// Date de dernière modification connue des données (max updated_at), lue sur
// la réponse brute AVANT filtrage : c'est la fraîcheur réelle du contenu.
export function derniereModification(d) {
  let max = null;
  const voir = v => { if (v && (!max || v > max)) max = v; };
  for (const p of d.products || []) { voir(p.updated_at); for (const v of p.product_variants || []) voir(v.updated_at); }
  for (const o of d.offers || []) voir(o.updated_at);
  return max;
}
