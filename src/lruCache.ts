/*---------------------------------------------------------------------------------------------
 *  A least-recently-used cache of promised values, bounded by entry count and (optionally)
 *  total size. Concurrent gets of a missing key share one load; failed loads are not kept.
 *  Pure (unit tested in Node).
 *--------------------------------------------------------------------------------------------*/

interface Entry<V> {
	value: Promise<V>;
	/** Known once loaded. */
	size: number;
}

export class LruCache<V> {

	private readonly entries = new Map<string, Entry<V>>();
	private totalSize = 0;

	constructor(
		private readonly maxEntries: number,
		private readonly maxSize = Infinity,
		private readonly sizeOf: (value: V) => number = () => 0,
	) { }

	has(key: string): boolean {
		return this.entries.has(key);
	}

	get(key: string, load: () => Promise<V>): Promise<V> {
		const cached = this.entries.get(key);
		if (cached) {
			// Most recently used last.
			this.entries.delete(key);
			this.entries.set(key, cached);
			return cached.value;
		}
		const entry: Entry<V> = { value: load(), size: 0 };
		this.entries.set(key, entry);
		entry.value.then(value => {
			if (this.entries.get(key) === entry) {
				entry.size = this.sizeOf(value);
				this.totalSize += entry.size;
				this.evict();
			}
		}, () => {
			if (this.entries.get(key) === entry) {
				this.entries.delete(key); // a later get tries again
			}
		});
		this.evict();
		return entry.value;
	}

	private evict(): void {
		for (const [key, entry] of this.entries) {
			if (this.entries.size <= this.maxEntries && this.totalSize <= this.maxSize) {
				break;
			}
			this.entries.delete(key);
			this.totalSize -= entry.size;
		}
	}
}
