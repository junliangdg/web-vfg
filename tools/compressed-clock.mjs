// Experimental scheduler for the numbered CFR files only. All times are milliseconds.
// Anchor freshness and lookahead are trial parameters, not product settings.
export class CompressedClock {
  constructor(fps, lead = 75, maxAge = 120) {
    this.period = 1000 / fps;
    this.lead = lead;
    this.maxAge = maxAge;
    this.epoch = 0;
  }

  invalidate() {
    this.anchor = undefined;
    this.previous = undefined;
    return ++this.epoch;
  }

  update(epoch, wall, media, bufferedUntil) {
    if (epoch !== this.epoch) return false;
    const prior = this.anchor;
    if (![wall, media, bufferedUntil].every(Number.isFinite) || bufferedUntil <= media ||
        (prior && (wall < prior.wall || wall - prior.wall > this.maxAge ||
          Math.abs(media - prior.media - (wall - prior.wall)) > this.period))) {
      this.invalidate();
      return false;
    }
    this.anchor = { wall, media, bufferedUntil };
    return true;
  }

  take(epoch, now, pts) {
    const anchor = this.anchor;
    if (!anchor || epoch !== this.epoch) return false;
    const age = now - anchor.wall;
    const media = anchor.media + age;
    if (!Number.isFinite(age + pts) || age < 0 || age > this.maxAge || media >= anchor.bufferedUntil) {
      this.invalidate();
      return false;
    }
    if (pts >= anchor.bufferedUntil || pts > media + this.lead + .001 || pts < media - this.period ||
        (this.previous === undefined && pts < anchor.media) ||
        (this.previous !== undefined && pts <= this.previous)) return false;
    const reset = this.previous === undefined || pts - this.previous > this.period * 1.5;
    this.previous = pts;
    return { epoch, pts, reset };
  }

  current(work, now) {
    if (!this.anchor || work.epoch !== this.epoch) return false;
    const age = now - this.anchor.wall;
    if (!Number.isFinite(age) || age < 0 || age > this.maxAge ||
        this.anchor.media + age >= this.anchor.bufferedUntil) {
      this.invalidate();
      return false;
    }
    return work.pts < this.anchor.bufferedUntil;
  }
}
