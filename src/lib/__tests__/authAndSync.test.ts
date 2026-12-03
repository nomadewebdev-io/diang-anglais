import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import viteConfigRaw from '../../../vite.config.ts?raw';
import { AuthView } from '../../components/AuthView';
import {
  formatPasswordRejectionError,
  MemoryBackendAdapter,
  parseAuthCallbackFromLocation,
  RemoteLearnerProfileRow,
  RESET_PASSWORD_PATH,
  setBackendAdapterForTest,
  validateEmail,
  validatePassword,
  validatePasswordMatch,
  VERIFY_EMAIL_PATH,
} from '../backend';
import {
  clearAllLocalAccountData,
  createInitialAppState,
  createLocalProfile,
  MULTI_PROFILE_STORAGE_KEY,
  parseImportedProgressJSON,
  saveMultiProfileStore,
  serializeProgressJSON,
} from '../storage';
import {
  CONFLICT_BACKUP_STORAGE_KEY,
  createSyncController,
  ensureUuidProfileIds,
  hasMeaningfulLocalData,
  isUuid,
  loadConflictBackups,
  mergeProfilesByUpdatedAt,
  prepareStoreForAuthenticatedUser,
  SYNC_DEBOUNCE_MS,
  toRemoteRow,
} from '../sync';
import { MultiProfileStore, SyncStatus } from '../types';

const sourceFilesRaw = import.meta.glob('../../**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('auth, synchronisation Appwrite, confidentialité & sécurité', () => {
  beforeEach(() => {
    const mem = createMemoryStorage();
    const target = new EventTarget();
    const mockWindow = Object.assign(target, {
      localStorage: mem,
    });
    Object.defineProperty(globalThis, 'window', {
      value: mockWindow,
      writable: true,
      configurable: true,
    });
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('valide les mots de passe (8 caractères minimum), la correspondance exacte (avec espaces) et les refus Appwrite', () => {
    expect(validatePassword('1234567').valid).toBe(false);
    expect(validatePassword('').valid).toBe(false);
    expect(validatePassword('motdepasse8').valid).toBe(true);

    // Correspondance exacte sans trim
    expect(validatePasswordMatch('MonMotDePasse2026!', 'MonMotDePasse2026!').valid).toBe(true);
    expect(validatePasswordMatch('MonMotDePasse2026!', 'AutreMotDePasse2026!').valid).toBe(false);
    expect(validatePasswordMatch('MonMotDePasse2026! ', 'MonMotDePasse2026!').valid).toBe(false);
    expect(validatePasswordMatch(' MonMotDePasse2026! ', ' MonMotDePasse2026! ').valid).toBe(true);

    // Traduction des refus Appwrite en français
    expect(formatPasswordRejectionError(new Error('Password is too commonly used'))).toMatch(
      /trop courant/i
    );
    expect(formatPasswordRejectionError(new Error('Password contains personal data'))).toMatch(
      /données personnelles/i
    );
    expect(formatPasswordRejectionError(new Error('Password must be at least 8 characters'))).toMatch(
      /8 caractères/i
    );
    expect(formatPasswordRejectionError(new Error('Invalid token or expired secret'))).toMatch(
      /expiré/i
    );

    expect(validateEmail('invalide').valid).toBe(false);
    expect(validateEmail('aminata@example.com').valid).toBe(true);
  });

  it('sépare strictement /verifier-email et /nouveau-mot-de-passe sans jamais confondre un lien de confirmation (même avec expire)', async () => {
    // 1. Un lien avec userId, secret et expire sur / ne déclenche JAMAIS recovery
    expect(
      parseAuthCallbackFromLocation(
        '?userId=u123&secret=sec456&expire=2026-12-01T00:00:00.000Z',
        '/'
      )
    ).toEqual({ kind: 'none' });

    // 2. /verifier-email avec expire déclenche uniquement verification (jamais recovery)
    const verifyCb = parseAuthCallbackFromLocation(
      '?userId=u123&secret=sec456&expire=2026-12-01T00:00:00.000Z',
      VERIFY_EMAIL_PATH
    );
    expect(verifyCb).toEqual({
      kind: 'verification',
      userId: 'u123',
      secret: 'sec456',
    });

    // 3. /verifier-email sans paramètres signale un lien invalide/expiré
    expect(parseAuthCallbackFromLocation('', VERIFY_EMAIL_PATH)).toEqual({
      kind: 'verification',
      invalidLink: true,
    });

    // 4. /nouveau-mot-de-passe déclenche recovery
    expect(
      parseAuthCallbackFromLocation(
        '?userId=u123&secret=sec456&expire=2026-12-01T00:00:00.000Z',
        RESET_PASSWORD_PATH
      )
    ).toEqual({
      kind: 'recovery',
      userId: 'u123',
      secret: 'sec456',
    });

    // 5. Gestion du lien de vérification expiré et renvoi dans l'adaptateur
    const adapter = new MemoryBackendAdapter();
    const signUpRes = await adapter.signUp('khadija@example.com', 'MotDePasseSolide9!');
    expect(signUpRes.ok).toBe(true);
    const uid = signUpRes.user!.id;

    const expiredRes = await adapter.completeEmailVerification(uid, 'expired-secret');
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.message).toMatch(/expiré|invalide/i);

    const resendRes = await adapter.resendEmailVerification(
      'khadija@example.com',
      'MotDePasseSolide9!'
    );
    expect(resendRes.ok).toBe(true);

    const validVerifyRes = await adapter.completeEmailVerification(uid, 'valid-secret');
    expect(validVerifyRes.ok).toBe(true);
    expect(validVerifyRes.message).toMatch(/Email confirmé/i);
  });

  it('affiche les boutons afficher/masquer accessibles, autocomplete="new-password" et n’affiche jamais le formulaire de mot de passe sur un lien de vérification', () => {
    const adapter = new MemoryBackendAdapter();
    setBackendAdapterForTest(adapter);

    // Rendu de l'écran de connexion / vérification : pas de champ "Confirmer le mot de passe"
    const loginHtml = renderToStaticMarkup(
      React.createElement(AuthView, {
        initialMode: 'login',
        onOpenLegal: () => {},
      })
    );
    expect(loginHtml).not.toContain('Confirmer le mot de passe');
    expect(loginHtml).toContain('aria-label="Afficher le mot de passe"');

    // Rendu de l'écran /nouveau-mot-de-passe : 2 champs new-password + 2 boutons afficher/masquer
    const recoveryHtml = renderToStaticMarkup(
      React.createElement(AuthView, {
        initialMode: 'recovery',
        onOpenLegal: () => {},
      })
    );
    expect(recoveryHtml).toContain('Nouveau mot de passe');
    expect(recoveryHtml).toContain('Confirmer le mot de passe');
    expect(recoveryHtml).toContain('aria-label="Afficher le mot de passe"');
    expect(recoveryHtml).toContain('aria-label="Afficher la confirmation du mot de passe"');
    expect(recoveryHtml.match(/autoComplete="new-password"|autocomplete="new-password"/g)?.length).toBe(
      2
    );
  });

  it('déclenche un envoi différé après 5 s, gère le mode hors-ligne et reprend au retour online via MemoryBackendAdapter', async () => {
    let online = true;
    const userId = '00000000-0000-4000-8000-000000000001';
    const adapter = new MemoryBackendAdapter();
    adapter.seedSignedInUser({
      id: userId,
      email: 'awa@example.com',
      password: 'password123',
      emailVerification: true,
    });

    const profile = createLocalProfile('Awa', 'adult');
    profile.state.xp = 120;
    let currentStore: MultiProfileStore = {
      version: 2,
      activeProfileId: profile.id,
      profiles: [profile],
    };

    const statuses: SyncStatus[] = [];
    const controller = createSyncController({
      userId,
      adapter,
      getLocalStore: () => currentStore,
      onMergedStore: (next) => {
        currentStore = next;
      },
      onStatusChange: (s) => statuses.push(s),
      isOnline: () => online,
    });

    // 1. Envoi différé 5 s
    controller.scheduleSync();
    expect(await adapter.listProfiles(userId)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS - 100);
    expect(await adapter.listProfiles(userId)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(150);
    const saved = await adapter.listProfiles(userId);
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toBe('Awa');
    expect(statuses[statuses.length - 1]).toBe('synced');

    // 2. Passage hors-ligne puis reprise online
    online = false;
    window.dispatchEvent(new Event('offline'));
    expect(statuses[statuses.length - 1]).toBe('offline');

    currentStore.profiles[0].state.xp = 240;
    currentStore.profiles[0].updatedAt = new Date(Date.now() + 10000).toISOString();
    controller.scheduleSync();
    await vi.advanceTimersByTimeAsync(SYNC_DEBOUNCE_MS + 100);
    expect((await adapter.listProfiles(userId))[0].data.xp).toBe(120);

    online = true;
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(10);
    expect((await adapter.listProfiles(userId))[0].data.xp).toBe(240);
    expect(statuses[statuses.length - 1]).toBe('synced');

    controller.dispose();
  });

  it('résout les conflits par client_updated_at le plus récent et sauvegarde la version locale écrasée', () => {
    const profile = createLocalProfile('Moussa', 'child');
    profile.updatedAt = '2026-11-10T10:00:00.000Z';
    profile.state.xp = 45;

    const remoteState = createInitialAppState('child');
    remoteState.xp = 220;
    const remoteRow: RemoteLearnerProfileRow = {
      id: profile.id,
      user_id: '00000000-0000-4000-8000-000000000001',
      name: 'Moussa',
      kind: 'child',
      data: remoteState,
      version: 2,
      client_updated_at: '2026-11-12T15:30:00.000Z',
    };

    const { mergedStore, profilesToPush, conflictsResolved } = mergeProfilesByUpdatedAt(
      {
        version: 2,
        activeProfileId: profile.id,
        profiles: [profile],
      },
      [remoteRow]
    );

    expect(conflictsResolved).toBe(1);
    expect(profilesToPush).toHaveLength(0);
    expect(mergedStore.profiles[0].state.xp).toBe(220);

    const backups = loadConflictBackups();
    expect(backups).toHaveLength(1);
    expect(backups[0].profileId).toBe(profile.id);
    expect(backups[0].localProfile.state.xp).toBe(45);
  });

  it('applique la limite stricte de 4 profils maximum par compte dans MemoryBackendAdapter', async () => {
    const userId = '00000000-0000-4000-8000-000000000002';
    const adapter = new MemoryBackendAdapter();
    adapter.seedSignedInUser({
      id: userId,
      email: 'parent@example.com',
      password: 'password123',
      emailVerification: true,
    });

    const rows = [1, 2, 3, 4].map((n) =>
      toRemoteRow(userId, createLocalProfile(`Profil ${n}`, n === 1 ? 'adult' : 'child'))
    );
    await adapter.upsertProfiles(userId, rows);
    expect(await adapter.listProfiles(userId)).toHaveLength(4);

    const fifth = toRemoteRow(userId, createLocalProfile('Profil 5', 'child'));
    await expect(adapter.upsertProfiles(userId, [fifth])).rejects.toThrow(
      /4 profils maximum/i
    );
  });

  it('détecte et migre les données locales avec IDs legacy vers des UUID pour le compte', () => {
    const legacyState = createInitialAppState('adult');
    legacyState.xp = 80;
    const legacyStore: MultiProfileStore = {
      version: 2,
      activeProfileId: 'profile-adult-1',
      profiles: [
        {
          id: 'profile-adult-1',
          name: 'Khadija',
          mode: 'adult',
          createdAt: '2026-11-01T08:00:00.000Z',
          state: legacyState,
        },
      ],
    };

    expect(hasMeaningfulLocalData(legacyStore)).toBe(true);
    const migrated = ensureUuidProfileIds(legacyStore);
    expect(isUuid(migrated.profiles[0].id)).toBe(true);
    expect(migrated.activeProfileId).toBe(migrated.profiles[0].id);
  });

  it('exporte la progression et nettoie compte + données locales lors de deleteAccount', async () => {
    const userId = '00000000-0000-4000-8000-000000000003';
    const adapter = new MemoryBackendAdapter();
    adapter.seedSignedInUser({
      id: userId,
      email: 'fatou@example.com',
      password: 'password123',
      emailVerification: true,
    });

    const p = createLocalProfile('Fatou', 'adult');
    p.state.xp = 310;
    await adapter.upsertProfiles(userId, [toRemoteRow(userId, p)]);

    const exportedRemote = await adapter.exportAccountData(userId);
    expect(exportedRemote).toHaveLength(1);
    expect(exportedRemote[0].data.xp).toBe(310);

    const json = serializeProgressJSON(p.state);
    const parsed = parseImportedProgressJSON(json);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.state.xp).toBe(310);
    }

    window.localStorage.setItem(MULTI_PROFILE_STORAGE_KEY, '{"version":2}');
    window.localStorage.setItem('diang-anglais:v1', '{}');
    window.localStorage.setItem(CONFLICT_BACKUP_STORAGE_KEY, '[]');
    window.localStorage.setItem('diang-anglais:audio-settings:v1', '{}');

    const delRes = await adapter.deleteAccount();
    expect(delRes.ok).toBe(true);
    expect(await adapter.getSession()).toBeNull();
    expect(await adapter.listProfiles(userId)).toHaveLength(0);

    clearAllLocalAccountData();
    expect(window.localStorage.getItem(MULTI_PROFILE_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem('diang-anglais:v1')).toBeNull();
    expect(window.localStorage.getItem(CONFLICT_BACKUP_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem('diang-anglais:audio-settings:v1')).toBeNull();
  });

  it('isole strictement les sessions entre compte A ("nomade") et compte B ("boubacar") sans fuite ni erreur de synchronisation', async () => {
    const adapter = new MemoryBackendAdapter();
    const userA = '00000000-0000-4000-8000-0000000000aa';
    const userB = '00000000-0000-4000-8000-0000000000bb';

    adapter.seedSignedInUser({
      id: userA,
      email: 'compte-a@example.com',
      password: 'PasswordA123!',
      emailVerification: true,
    });
    const profileNomade = createLocalProfile('nomade', 'adult');
    profileNomade.state.xp = 150;
    await adapter.upsertProfiles(userA, [toRemoteRow(userA, profileNomade)]);

    // Prépare aussi le compte B côté cloud avec "boubacar" à 0 XP
    const profileBoubacar = createLocalProfile('boubacar', 'adult');
    profileBoubacar.state.xp = 0;
    await adapter.upsertProfiles(userB, [toRemoteRow(userB, profileBoubacar)]);

    // 1. Synchronisation du compte A -> store local contient "nomade"
    let storeA: MultiProfileStore = {
      version: 2,
      activeProfileId: '',
      profiles: [],
    };
    const statusesA: SyncStatus[] = [];
    const prepA = prepareStoreForAuthenticatedUser(userA, storeA);
    expect(prepA.needsImportPrompt).toBe(false);
    const ctrlA = createSyncController({
      userId: userA,
      adapter,
      getLocalStore: () => storeA,
      onMergedStore: (next) => {
        storeA = next;
      },
      onStatusChange: (s) => statusesA.push(s),
      isOnline: () => true,
    });
    const resA = await ctrlA.syncNow();
    expect(resA).toBe('synced');
    expect(storeA.profiles).toHaveLength(1);
    expect(storeA.profiles[0].name).toBe('nomade');
    expect(storeA.profiles[0].state.xp).toBe(150);
    ctrlA.dispose();

    // 2. Déconnexion du compte A (suppression session + nettoyage local)
    await adapter.signOut();
    expect(await adapter.getSession()).toBeNull();
    clearAllLocalAccountData();
    const resetStore: MultiProfileStore = { version: 2, activeProfileId: '', profiles: [] };
    saveMultiProfileStore(resetStore);

    // 3. Connexion au compte B -> même si un store résiduel du compte A était encore en mémoire,
    // il est isolé et remplacé uniquement par les données du compte B ("boubacar", 0 XP)
    const signInB = await adapter.signIn('compte-a@example.com', 'PasswordA123!');
    expect(signInB.ok).toBe(true);
    await adapter.signOut();
    adapter.seedSignedInUser({
      id: userB,
      email: 'compte-b@example.com',
      password: 'PasswordB123!',
      emailVerification: true,
    });

    // Simule un résidu de storeA encore en mémoire alors que sync-owner appartient à userA
    window.localStorage.setItem('diang-anglais:sync-owner:v1', userA);
    const prepB = prepareStoreForAuthenticatedUser(userB, storeA);
    expect(prepB.needsImportPrompt).toBe(false);
    expect(prepB.store.profiles).toHaveLength(0);

    let storeB = prepB.store;
    const statusesB: SyncStatus[] = [];
    const ctrlB = createSyncController({
      userId: userB,
      adapter,
      getLocalStore: () => storeB,
      onMergedStore: (next) => {
        storeB = next;
      },
      onStatusChange: (s) => statusesB.push(s),
      isOnline: () => true,
    });
    const resB = await ctrlB.syncNow();
    expect(resB).toBe('synced');
    expect(statusesB).not.toContain('error');
    expect(storeB.profiles).toHaveLength(1);
    expect(storeB.profiles[0].name).toBe('boubacar');
    expect(storeB.profiles[0].state.xp).toBe(0);
    expect((await adapter.listProfiles(userB)).map((r) => r.name)).toEqual(['boubacar']);
    ctrlB.dispose();
  });

  it('configure Workbox en NetworkOnly pour Appwrite, isole le SDK dans lib/backend/appwrite et n’expose aucune clé serveur ni ancien backend', () => {
    const legacyBackendRegex = new RegExp(`supa${'base'}`, 'i');
    expect(viteConfigRaw).toContain("handler: 'NetworkOnly'");
    expect(viteConfigRaw).toContain('appwrite');
    expect(viteConfigRaw).not.toMatch(legacyBackendRegex);

    for (const [filePath, content] of Object.entries(sourceFilesRaw)) {
      if (filePath.includes('authAndSync.test.ts')) continue;
      expect(content).not.toMatch(/service_role/i);
      expect(content).not.toMatch(/APPWRITE_API_KEY/i);
      expect(content).not.toMatch(legacyBackendRegex);
      if (!filePath.endsWith('/backend/appwrite.ts')) {
        expect(content).not.toMatch(/from\s+['"]appwrite['"]/);
        expect(content).not.toMatch(/import\(\s*['"]appwrite['"]\s*\)/);
      }
    }
  });
});
