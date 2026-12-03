import { Client, Query, TablesDB, Users } from 'node-appwrite';

export default async ({ req, res, log, error }) => {
  const callerUserId = String(req.headers['x-appwrite-user-id'] || '').trim();
  const dynamicApiKey = req.headers['x-appwrite-key'];

  log(`[delete-my-account] Démarrage pour callerUserId=${callerUserId || '(absent)'}`);

  if (!callerUserId) {
    error('[delete-my-account] En-tête x-appwrite-user-id manquant.');
    return res.json({ ok: false, message: 'Authentification requise.' }, 401);
  }
  if (!dynamicApiKey) {
    error(
      '[delete-my-account] Clé dynamique manquante (scopes requis: users.read, users.write, sessions.write, rows.read, rows.write).'
    );
    return res.json({ ok: false, message: 'Configuration serveur invalide.' }, 500);
  }

  const endpoint = process.env.APPWRITE_FUNCTION_API_ENDPOINT;
  const projectId = process.env.APPWRITE_FUNCTION_PROJECT_ID;
  const databaseId = process.env.APPWRITE_DATABASE_ID || 'diang-anglais-db';
  const tableId = process.env.APPWRITE_TABLE_ID || 'learner_profiles';

  if (!endpoint || !projectId) {
    error('[delete-my-account] Variables APPWRITE_FUNCTION_API_ENDPOINT ou APPWRITE_FUNCTION_PROJECT_ID manquantes.');
    return res.json({ ok: false, message: 'Configuration serveur incomplète.' }, 500);
  }

  const client = new Client()
    .setEndpoint(endpoint)
    .setProject(projectId)
    .setKey(dynamicApiKey);

  const tablesDB = new TablesDB(client);
  const users = new Users(client);

  try {
    // 1. Vérifier que l'utilisateur existe toujours
    await users.get({ userId: callerUserId });
    log(`[delete-my-account] Utilisateur vérifié: ${callerUserId}`);

    // 2. Supprimer toutes les lignes learner_profiles appartenant à cet utilisateur
    let deletedRows = 0;
    while (true) {
      const rowsRes = await tablesDB.listRows({
        databaseId,
        tableId,
        queries: [Query.equal('user_id', callerUserId), Query.limit(25)],
      });
      if (!rowsRes.rows || rowsRes.rows.length === 0) break;

      for (const row of rowsRes.rows) {
        await tablesDB.deleteRow({
          databaseId,
          tableId,
          rowId: row.$id,
        });
        deletedRows += 1;
      }
      if (rowsRes.rows.length < 25) break;
    }
    log(`[delete-my-account] Lignes supprimées: ${deletedRows}`);

    // 3. Révoquer toutes les sessions actives avant la suppression du compte
    try {
      await users.deleteSessions({ userId: callerUserId });
      log(`[delete-my-account] Sessions actives supprimées pour ${callerUserId}`);
    } catch (sessionErr) {
      log(
        `[delete-my-account] Avertissement suppression sessions (${callerUserId}): ${
          sessionErr?.message || sessionErr
        }`
      );
    }

    // 4. Supprimer l'utilisateur
    await users.delete({ userId: callerUserId });
    log(`[delete-my-account] Compte supprimé avec succès: ${callerUserId}`);

    return res.json({ ok: true });
  } catch (err) {
    error(
      `[delete-my-account] Échec pour ${callerUserId} (code=${err?.code ?? 'n/a'}, type=${
        err?.type ?? 'n/a'
      }): ${err?.message || err}`
    );
    return res.json({ ok: false, message: 'Suppression impossible.' }, 500);
  }
};
