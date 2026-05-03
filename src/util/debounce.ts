export function debounceAsync<T extends unknown[]>(
  fn: (...args: T) => Promise<void>,
  wait: number,
): {
  call: (...args: T) => void;
  flush: () => Promise<void>;
} {
  let timer: NodeJS.Timeout | null = null;
  let pending: Promise<void> | null = null;
  let lastArgs: T | null = null;

  const fire = async (): Promise<void> => {
    timer = null;
    if (lastArgs === null) return;
    const args = lastArgs;
    lastArgs = null;
    pending = (async () => {
      try {
        await fn(...args);
      } finally {
        pending = null;
      }
    })();
    await pending;
  };

  return {
    call(...args: T) {
      lastArgs = args;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void fire();
      }, wait);
    },
    async flush() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
        await fire();
      }
      if (pending) await pending;
    },
  };
}
