# Vérification Diang-Anglais — Isolation de Session Entre Comptes

## Cause racine identifiée
1. `handleSignOut` dans `src/App.tsx` appelait `signOut()` mais ne réinitialisait pas le `MultiProfileStore` en mémoire ni le `localStorage`, et les écritures différées (`scheduleSaveMultiProfileStore`) pouvaient encore écrire les données du compte A après déconnexion.
2. À la connexion au compte B, `mergeProfilesByUpdatedAt` voyait le profil du compte A absent des lignes distantes du compte B et tentait de l'envoyer (`upsertRow`) avec son `rowId` existant appartenant au compte A, déclenchant une erreur Appwrite (permissions document `Role.user(compteA)`) et affichant le statut `"Erreur"` tout en conservant le profil résiduel du compte A.

## Corrections apportées
- [x] **Déconnexion propre (`src/App.tsx`, `src/lib/storage.ts`)** : `cancelPendingStorageWrites()` annule tout timer/idle callback d'écriture en attente dans `clearAllLocalAccountData()`, et `handleSignOut` réinitialise l'état React global (`store`, `syncStatus`, `pendingLocalImport`, modales, onglet actif, `authUser`, `authStatus`) après `account.deleteSession({ sessionId: 'current' })`.
- [x] **Isolation par `user_id` à la connexion (`src/lib/sync.ts`, `src/App.tsx`)** : suivi du propriétaire local (`diang-anglais:sync-owner:v1`) via `prepareStoreForAuthenticatedUser` ; toute donnée locale appartenant à un autre `user_id` est purgée avant `syncNow()`, empêchant toute fuite de profil ou collision `upsertRow`.
- [x] **Tests unitaires (`src/lib/__tests__/authAndSync.test.ts`)** : simulation complète de déconnexion du compte A (`"nomade"`, `150 XP`) puis connexion au compte B (`"boubacar"`, `0 XP`), vérifiant l'absence de fuite et de statut `'error'`.

## Contrôles automatisés
- `npm test` (`validate-data.js` + `vitest run`) : **10 fichiers de test, 67 tests passés**.
- `npm run build` (`tsc -b && vite build && node scripts/check-budget.js`) : **0 erreur TypeScript, tous les budgets respectés**.
- `npm run check:deploy` : **prêt pour Cloudflare Pages**.
