export class StartTrigger {
  active: boolean;
  readonly price: number | undefined;
  readonly direction: 'below' | 'above';
  constructor(price: number | undefined, direction: 'below' | 'above') {
    this.price = price;
    this.direction = direction;
    if (price !== undefined && (!Number.isFinite(price) || price <= 0)) throw Error('--startPrice must be positive');
    this.active = price === undefined;
  }
  observe(price: number, tradeTime: number, now: number, ready: boolean, position: number): boolean {
    if (this.active || !ready || position !== 0 || !Number.isFinite(price) || price <= 0) return false;
    if (!Number.isFinite(tradeTime) || now - tradeTime > 15000 || tradeTime > now + 2000) return false;
    if (this.direction === 'below' ? price > this.price! : price < this.price!) return false;
    this.active = true;
    return true;
  }
}
