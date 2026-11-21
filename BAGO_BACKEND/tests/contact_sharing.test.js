import { expect, it, vi } from 'vitest';
vi.mock('../controllers/AdminControllers/setting.js', () => ({ getAppSettings: async () => ({ chatModerationEnabled: false, chatAllowContactSharing: false }) }));
vi.mock('../services/aiService.js', () => ({ askClaude: vi.fn(), isAiEnabled: () => false }));
import { classifyChatMessage } from '../services/chatPolicyService.js';
it('always permits repeated phone sharing and requests a disclaimer despite old settings', async () => {
  for (let i = 0; i < 3; i++) {
    expect(await classifyChatMessage('Call me +34 612 345 678')).toMatchObject({ flagged: true, allowContactSharing: true, reasonCode: 'contact_details_shared' });
  }
});
