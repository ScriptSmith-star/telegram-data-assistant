export interface Clock {
  now(): Date;
  nowMs(): number;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }

  nowMs(): number {
    return Date.now();
  }
}

export class FakeClock implements Clock {
  private currentMs: number;

  constructor(initial: Date | number = new Date('2026-01-15T12:00:00.000Z')) {
    this.currentMs = typeof initial === 'number' ? initial : initial.getTime();
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowMs(): number {
    return this.currentMs;
  }

  set(value: Date | number): void {
    this.currentMs = typeof value === 'number' ? value : value.getTime();
  }

  advanceMs(ms: number): void {
    this.currentMs += ms;
  }
}

export function createSystemClock(): Clock {
  return new SystemClock();
}
