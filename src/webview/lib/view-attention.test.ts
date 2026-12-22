import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => vi.resetModules());
afterEach(() => vi.restoreAllMocks());

describe('view attention', () => {
  it('counts recent input in a present view, but never in an unfocused window', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const { isViewAttended, setHostAttention, trackViewAttention } =
      await import('./view-attention');
    const onReturn = vi.fn();
    const dispose = trackViewAttention(onReturn);
    try {
      expect(isViewAttended()).toBe(true);
      setHostAttention({ present: true, active: false });
      expect(isViewAttended()).toBe(false);

      window.dispatchEvent(new Event('pointermove'));
      expect(isViewAttended()).toBe(true);
      window.dispatchEvent(new Event('pointermove'));
      expect(onReturn).toHaveBeenCalledOnce();

      now.mockReturnValue(61_000);
      expect(isViewAttended()).toBe(false);

      setHostAttention({ present: false, active: true });
      window.dispatchEvent(new Event('keydown'));
      expect(isViewAttended()).toBe(false);
      expect(onReturn).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it('is unattended while the document is hidden', async () => {
    const { isViewAttended, trackViewAttention } = await import('./view-attention');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const onReturn = vi.fn();
    const dispose = trackViewAttention(onReturn);
    try {
      expect(isViewAttended()).toBe(false);
      document.dispatchEvent(new Event('visibilitychange'));
      expect(onReturn).not.toHaveBeenCalled();
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      expect(onReturn).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });
});
