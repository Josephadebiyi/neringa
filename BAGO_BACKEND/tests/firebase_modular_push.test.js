import { afterEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ send: vi.fn(), initializeApp: vi.fn(), cert: vi.fn(), getApps: vi.fn() }));
vi.mock('../lib/postgres/db.js', () => ({ query:vi.fn(), queryOne:vi.fn() }));
vi.mock('firebase-admin/app', () => ({getApps:m.getApps, initializeApp:m.initializeApp, cert:m.cert}));
vi.mock('firebase-admin/messaging', () => ({getMessaging:()=>({send:m.send})}));
afterEach(()=>{ vi.unstubAllEnvs();vi.clearAllMocks();vi.resetModules(); });
it('sends FCM through modular Firebase APIs and preserves string notification data',async()=>{
 vi.stubEnv('FIREBASE_SERVICE_ACCOUNT_JSON','{"project_id":"test-project"}');
 m.getApps.mockReturnValue([]);m.initializeApp.mockReturnValue({name:'[DEFAULT]'});m.cert.mockReturnValue('credential');m.send.mockResolvedValue('message-id');
 const {sendPushNotificationToToken}=await import('../services/pushNotificationService.js');
 expect(await sendPushNotificationToToken('f'.repeat(140),'Hello','Welcome',{count:2})).toEqual({ok:true,provider:'fcm'});
 expect(m.initializeApp).toHaveBeenCalledWith({credential:'credential'});
 expect(m.send).toHaveBeenCalledWith(expect.objectContaining({data:{count:'2'}}));
 m.send.mockRejectedValue({code:'messaging/registration-token-not-registered',message:'Unregistered'});
 expect(await sendPushNotificationToToken('f'.repeat(140),'Hello','Welcome')).toMatchObject({ok:false,permanent:true});
});
