<script lang="ts">
  import type { BackupStatus } from "../../lib/api";
  import Icon from "../../shell/Icon.svelte";
  import { backupView } from "./model";

  let { backup = null, exported = false }: {
    backup?: BackupStatus | null;
    /** Set once the sheet saved an export in this session so step 1 checks off while waiting for the agent. */
    exported?: boolean;
  } = $props();

  const view = $derived(backupView(backup, exported));
</script>

<section class="card" aria-label="Backup" data-testid="backup-section">
  <div class="row">
    <div class="eyebrow">Backup</div>
    <span class="grow"></span>
    <span
      class="chip"
      class:info={view.badge.tone === "info"}
      class:ok={view.badge.tone === "ok"}
      class:danger={view.badge.tone === "danger"}
      data-testid="backup-badge"
    >{view.badge.label}</span>
  </div>

  <ol class="steps" aria-label="Backup steps">
    {#each view.steps as step, index (step.id)}
      <li
        class:done={step.state === "done"}
        class:running={step.state === "running"}
        class:failed={step.state === "failed"}
        data-step={step.id}
        data-state={step.state}
      >
        <span class="mk" aria-hidden="true">
          {#if step.state === "done"}
            <Icon name="check" size={10} />
          {:else if step.state === "running"}
            <span class="spin"></span>
          {:else if step.state === "failed"}
            <Icon name="x" size={10} />
          {:else}
            {index + 1}
          {/if}
        </span>
        <span class="sm">{step.label}</span>
      </li>
    {/each}
  </ol>

  {#if view.failed}
    <div class="failure xs" role="alert" data-testid="backup-failure">
      <Icon name="warning" size={13} />
      <div class="grow">
        <div class="failure-title">Backup failed</div>
        {#if view.note}<p data-testid="backup-note">{view.note}</p>{/if}
      </div>
    </div>
  {:else if view.note}
    <p class="xs muted" data-testid="backup-note">{view.note}</p>
  {/if}

  {#if view.linkUrl}
    <div class="link-row sm" data-testid="backup-link-row">
      <a class="backup-link" href={view.linkUrl} target="_blank" rel="noopener noreferrer" data-testid="backup-link">
        <Icon name="link" size={13} /> Open backup
      </a>
    </div>
  {/if}

  <p class="xs muted">
    Diffpanel never uploads files itself. Saving an export or submitting a review with reports notifies the agent with
    <code>export_ready</code>, and the agent reports each backup step back.
  </p>
</section>

<style>
  .card {
    display: grid; gap: 9px; padding: 12px 14px; border: 1px solid var(--dp-border); border-radius: 10px;
    background: var(--dp-surface);
  }
  .steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .steps li { display: flex; align-items: center; gap: 8px; color: var(--dp-muted); }
  .steps li.done, .steps li.running, .steps li.failed { color: var(--dp-strong); }
  .mk {
    display: grid; place-items: center; width: 18px; height: 18px; border-radius: 50%;
    border: 1px solid var(--dp-border-strong); font-size: 10px; background: var(--dp-card); flex: none;
  }
  .done .mk { background: var(--dp-ok); border-color: var(--dp-ok); color: var(--dp-on-fill); }
  .running .mk { border-color: var(--dp-accent); }
  .failed .mk { background: var(--dp-danger); border-color: var(--dp-danger); color: var(--dp-on-fill); }
  .spin {
    width: 10px; height: 10px; border-radius: 50%; border: 2px solid var(--dp-accent-soft);
    border-top-color: var(--dp-accent); animation: dp-backup-spin .8s linear infinite;
  }
  @keyframes dp-backup-spin { to { transform: rotate(360deg); } }
  .failure {
    display: flex; gap: 7px; align-items: flex-start; padding: 8px 10px; border-radius: 7px;
    background: var(--dp-danger-soft); color: var(--dp-danger-text);
  }
  .failure-title { font-weight: 500; }
  .link-row { display: flex; align-items: center; }
  .backup-link { display: inline-flex; align-items: center; gap: 5px; font-weight: 500; }
</style>
