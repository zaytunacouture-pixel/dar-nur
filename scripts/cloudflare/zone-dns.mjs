#!/usr/bin/env node
// Outil de conservation de la zone DNS dar-nur.fr (export texte OVH, format BIND).
//
//   comparer <export.txt> <serveur-de-noms>
//       Interroge DIRECTEMENT le serveur donné (ex. dns109.ovh.net aujourd'hui,
//       puis les deux serveurs attribués par Cloudflare AVANT de changer la
//       délégation) pour chaque enregistrement de l'export, et signale tout
//       écart : valeur absente, différente ou en trop (MX, TXT).
//   import-cloudflare <export.txt>
//       Écrit sur la sortie standard un fichier BIND importable dans Cloudflare :
//       sans SOA ni NS (gérés par Cloudflare), chaque enregistrement marqué
//       « cf-proxied:false » (DNS seul). Le domaine racine et www y restent
//       pointés vers GitHub Pages : changer de DNS ne change pas d'hébergeur.
//
// Lecture seule : requêtes DNS uniquement, rien n'est modifié nulle part.

import fs from 'node:fs';
import dns from 'node:dns/promises';

const ORIGINE = 'dar-nur.fr';
const [, , commande, fichier, serveur] = process.argv;

function lire(f) {
  const lignes = fs.readFileSync(f, 'utf8').replace(/\r/g, '').split('\n');
  const enr = []; let nom = '@'; let ttl = 3600; let dansSoa = false;
  for (const brute of lignes) {
    if (dansSoa) { if (brute.includes(')')) dansSoa = false; continue; }
    const l = brute.replace(/\s;.*$/, '');
    if (!l.trim()) continue;
    if (/^\$TTL\s+(\d+)/.test(l)) { ttl = Number(l.match(/^\$TTL\s+(\d+)/)[1]); continue; }
    const t = l.match(/"[^"]*"|\S+/g);
    if (!/^\s/.test(l)) nom = t.shift();
    let ttlL = ttl;
    if (/^\d+$/.test(t[0])) ttlL = Number(t.shift());
    if (t[0] === 'IN') t.shift();
    const type = t.shift().toUpperCase();
    if (type === 'SOA') { if (l.includes('(') && !l.includes(')')) dansSoa = true; continue; }
    enr.push({ nom, fqdn: nom === '@' ? ORIGINE : `${nom}.${ORIGINE}`, ttl: ttlL, type, valeur: t.join(' ') });
  }
  return enr;
}
const sansPoint = s => s.replace(/\.$/, '').toLowerCase();
const normaliser = r => r.type === 'TXT' ? r.valeur.replace(/^"|"$/g, '')
  : r.type === 'MX' ? (([p, h]) => `${Number(p)} ${sansPoint(h)}`)(r.valeur.split(/\s+/))
  : sansPoint(r.valeur);

async function comparer() {
  const enr = lire(fichier).filter(r => r.type !== 'NS');
  const ips = (await dns.resolve4(serveur).catch(() => [serveur]));
  const res = new dns.Resolver({ timeout: 4000, tries: 2 }); res.setServers(ips);
  const cache = new Map();
  const obtenir = async (fqdn, type) => {
    const k = `${fqdn} ${type}`;
    if (!cache.has(k)) cache.set(k, (async () => {
      try {
        if (type === 'A') return await res.resolve4(fqdn);
        if (type === 'AAAA') return await res.resolve6(fqdn);
        if (type === 'CNAME') return (await res.resolveCname(fqdn)).map(sansPoint);
        if (type === 'MX') return (await res.resolveMx(fqdn)).map(m => `${m.priority} ${sansPoint(m.exchange)}`);
        if (type === 'TXT') return (await res.resolveTxt(fqdn)).map(c => c.join(''));
        if (type === 'CAA') return (await res.resolveCaa(fqdn)).map(JSON.stringify);
        if (type === 'SRV') return (await res.resolveSrv(fqdn)).map(s => `${s.priority} ${s.weight} ${s.port} ${sansPoint(s.name)}`);
        return ['(type non vérifié)'];
      } catch (e) { return [`(erreur ${e.code || e.message})`]; }
    })());
    return cache.get(k);
  };
  let ok = 0; const ecarts = [];
  for (const r of enr) {
    const attendu = normaliser(r);
    const vu = await obtenir(r.fqdn, r.type);
    if (vu.includes(attendu)) ok++; else ecarts.push(`${r.fqdn} ${r.type} : attendu « ${attendu} », servi ${JSON.stringify(vu)}`);
  }
  // Valeurs servies en trop pour les ensembles multiples (MX, TXT, A) du domaine racine.
  for (const type of ['MX', 'TXT', 'A']) {
    const attendus = enr.filter(r => r.fqdn === ORIGINE && r.type === type).map(normaliser);
    for (const v of await obtenir(ORIGINE, type)) if (!v.startsWith('(') && !attendus.includes(v)) ecarts.push(`${ORIGINE} ${type} : valeur en trop « ${v} »`);
  }
  console.log(`Serveur ${serveur} (${ips.join(', ')}) : ${ok}/${enr.length} enregistrements conformes à ${fichier}`);
  console.log(ecarts.length ? '✘ écarts :\n  ' + ecarts.join('\n  ') : '✔ aucun écart');
  process.exit(ecarts.length ? 1 : 0);
}

function importCloudflare() {
  const enr = lire(fichier).filter(r => !['NS', 'SOA'].includes(r.type));
  const sortie = [`$ORIGIN ${ORIGINE}.`, `; Import Cloudflare généré par scripts/cloudflare/zone-dns.mjs depuis ${fichier.split(/[\\/]/).pop()}`,
    '; Tous les enregistrements en DNS seul (cf-proxied:false). Décocher aussi « Proxy imported DNS records ».'];
  for (const r of enr) sortie.push(`${r.nom === '@' ? `${ORIGINE}.` : `${r.nom}.${ORIGINE}.`}\t${r.ttl}\tIN\t${r.type}\t${r.valeur} ; cf_tags=cf-proxied:false`);
  process.stdout.write(sortie.join('\n') + '\n');
  console.error(`${enr.length} enregistrements écrits (SOA et NS exclus).`);
}

if (commande === 'comparer' && fichier && serveur) await comparer();
else if (commande === 'import-cloudflare' && fichier) importCloudflare();
else { console.error('Usage : zone-dns.mjs comparer <export.txt> <serveur> | import-cloudflare <export.txt>'); process.exit(2); }
