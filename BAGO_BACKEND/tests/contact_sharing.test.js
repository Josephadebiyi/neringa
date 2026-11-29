import { expect, it, vi } from 'vitest';
vi.mock('../controllers/AdminControllers/setting.js', () => ({ getAppSettings: vi.fn().mockResolvedValue({ chatModerationEnabled: false }) }));
vi.mock('../services/aiService.js', () => ({ askClaude: vi.fn(), isAiEnabled: () => false }));
import { classifyChatMessage } from '../services/chatPolicyService.js';
it('always warns for repeated phone sharing even when moderation is disabled', async () => {
  for (let i = 0; i < 3; i++) {
    expect(await classifyChatMessage('Call me +34 612 345 678')).toMatchObject({ flagged: true, warningOnly: true, reasonCode: 'contact_details_shared' });
  }
});
it('allows ordinary pickup messages without a contact warning', async () => {
  expect(await classifyChatMessage('See you at pickup')).toMatchObject({ flagged: false });
});
