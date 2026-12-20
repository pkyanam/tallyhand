import { removeClient, rotateClientSecret } from '@/lib/integrations/oauth-clients';
import { integrationFailure, integrationSession, reply } from '@/lib/integrations/session-gate';
import { refuseUnreadInput } from '@/server/request-input';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function DELETE(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  try { const userId = await integrationSession(req); const unread = await refuseUnreadInput(req); if (unread) return unread; await removeClient(userId, params.id); return reply({ data: { removed: true } }); }
  catch (error) { return integrationFailure(error); }
}
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  try { const userId = await integrationSession(req); const unread = await refuseUnreadInput(req, { body: [] }); if (unread) return unread; return reply({ data: await rotateClientSecret(userId, params.id) }); }
  catch (error) { return integrationFailure(error); }
}
