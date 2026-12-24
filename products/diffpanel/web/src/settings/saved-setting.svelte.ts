/** How a setting reaches the host. Either is absent when the host has no such call. */
interface SettingHost<T, Absent extends null | undefined> {
  read?: () => Promise<T | Absent>;
  save?: (value: T) => Promise<T | Absent>;
}

/** One choice kept with the host settings: shown at once, saved behind it, and put right by what the host answers. */
export abstract class SavedSetting<T, Absent extends null | undefined> {
  value: T;
  error = $state<string | null>(null);

  // False once the host has answered that it does not keep the setting.
  #kept = $state(true);
  #saved: T;
  #wanted: { value: T } | null = null;
  #failed: { value: T; reason: string } | null = null;
  #saving = false;
  #readAfterSave = false;
  // A read that started before a choice can finish after it. Only the newest may show.
  #version = 0;

  /** `absent` is the host's answer when it does not keep the setting, and `fallback` is what then applies. */
  protected constructor(
    private readonly host: SettingHost<T, Absent>,
    private readonly options: { name: string; initial: T; absent: Absent; fallback: T },
  ) {
    this.value = $state(options.initial);
    this.#saved = options.initial;
  }

  get canSet() {
    return this.host.save !== undefined && this.#kept;
  }

  /** Picks up a choice made in another window or browser. */
  async refresh() {
    if (this.#saving) this.#readAfterSave = true;
    else await this.#read();
  }

  /** Saves run one at a time, so the host ends on the last choice made. */
  async set(value: T) {
    const { save } = this.host;
    if (!save) return;
    this.#version += 1;
    this.#wanted = { value };
    this.error = null;
    this.#show(value);
    if (this.#saving) return;
    this.#saving = true;
    while (this.#wanted !== null) {
      const next: { value: T } = this.#wanted;
      this.#wanted = null;
      this.#failed = null;
      this.#readAfterSave = false;
      try {
        const saved = await save(next.value);
        this.#confirm(saved);
        if (saved === this.options.absent) throw new Error("This host does not keep it.");
      } catch (error) {
        this.#failed = { value: next.value, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    this.#saving = false;
    // After a failure too: the host may have saved it before the reply was lost.
    if (this.#failed !== null || this.#readAfterSave) await this.#read();
    else this.#show(this.#saved);
  }

  /** Runs whenever the shown value may have changed. */
  protected shown?(value: T): void;

  /** Runs with each value the host confirms. */
  protected confirmed?(value: T): void;

  /** Shows what the host holds, or the last answer it gave, and says so if the last choice is not saved. */
  async #read() {
    const { read } = this.host;
    if (!read && this.#failed === null) return;
    const version = ++this.#version;
    let answer: { saved: T | Absent } | undefined;
    try {
      if (read) answer = { saved: await read() };
    } catch { /* Keep the last known value. */ }
    if (version !== this.#version) return;
    if (answer) this.#confirm(answer.saved);
    this.#show(this.#saved);
    this.error = this.#failed && `Could not save the ${this.options.name}. ${this.#failed.reason}`;
  }

  #confirm(saved: T | Absent) {
    this.#kept = saved !== this.options.absent;
    this.#saved = this.#kept ? (saved as T) : this.options.fallback;
    this.confirmed?.(this.#saved);
    if (this.#failed && saved === this.#failed.value) this.#failed = null;
  }

  #show(value: T) {
    this.value = value;
    this.shown?.(value);
  }
}
