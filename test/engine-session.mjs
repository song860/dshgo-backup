export async function restoreTestSession(load, ctx, id, artifact) {
  const api = await load('dsh-session')
  const cut = api.SessionLogOffset(artifact.inheritedEventCount)
  if (api.Session?.fromRestore) {
    return api.Session.fromRestore(id, artifact.events, artifact.header, cut, 'detached')
  }
  const { Session } = await load('dsh-session-store')
  const { ArraySessionData, SessionDataService } = await load('dsh-session-data')
  const log = api.checkSessionLog(id, artifact.header, artifact.events, cut, 'snapshot')
  const data = new ArraySessionData(log, new SessionDataService(ctx))
  return Session.fromData(data, { mode: 'restore' })
}
