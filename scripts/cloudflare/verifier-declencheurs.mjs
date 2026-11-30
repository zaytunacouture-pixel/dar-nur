#!/usr/bin/env node
// Vérifie que chaque workflow cité dans « workflow_run » de deploy-cloudflare.yml
// existe sous ce nom exact (champ « name: ») dans .github/workflows/.
// GitHub déclenche workflow_run par NOM de workflow : un renommage silencieux
// ferait cesser tout redéploiement après régénération, sans aucune erreur.
// Hors ligne, lecture seule.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RACINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOSSIER = path.join(RACINE, '.github', 'workflows');
const DEPLOIEMENT = 'deploy-cloudflare.yml';

const nomDe = texte => {
  const m = texte.match(/^name:\s*(.+?)\s*$/m);
  return m ? m[1].replace(/^(["'])(.*)\1$/, '$2') : null;
};
const noms = new Map();
for (const f of fs.readdirSync(DOSSIER).filter(f => /\.ya?ml$/.test(f))) {
  const n = nomDe(fs.readFileSync(path.join(DOSSIER, f), 'utf8'));
  if (n) noms.set(n, f);
}

const lignes = fs.readFileSync(path.join(DOSSIER, DEPLOIEMENT), 'utf8').replace(/\r/g, '').split('\n');
const debut = lignes.findIndex(l => /^\s{2}workflow_run:\s*$/.test(l));
if (debut < 0) { console.error(`✘ ${DEPLOIEMENT} : bloc workflow_run introuvable`); process.exit(1); }
const cites = [];
let dansListe = false;
for (const l of lignes.slice(debut + 1)) {
  if (/^\s{0,3}\S/.test(l)) break;                 // fin du bloc workflow_run
  if (/^\s{4}workflows:\s*$/.test(l)) { dansListe = true; continue; }
  if (dansListe && /^\s{6}-\s/.test(l)) { cites.push(l.replace(/^\s{6}-\s*/, '').replace(/^(["'])(.*)\1$/, '$2')); continue; }
  if (dansListe && /^\s{4}\S/.test(l)) dansListe = false;
}
if (!cites.length) { console.error(`✘ ${DEPLOIEMENT} : aucune entrée sous workflow_run.workflows`); process.exit(1); }

let erreurs = 0;
for (const n of cites) {
  if (noms.has(n)) console.log(`✔ « ${n} » → ${noms.get(n)}`);
  else { erreurs++; console.error(`✘ « ${n} » ne correspond à aucun workflow (noms existants : ${[...noms.keys()].map(k => `« ${k} »`).join(', ')})`); }
}
process.exit(erreurs ? 1 : 0);
