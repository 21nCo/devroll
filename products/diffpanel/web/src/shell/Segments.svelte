<!-- A labelled row of buttons that picks one of a few options. -->
<script lang="ts" generics="Id extends string">
  let { label, options, value, onpick }: {
    label: string;
    options: readonly { id: Id; label: string }[];
    value: Id;
    onpick: (id: Id) => void;
  } = $props();
</script>

<div class="seg" role="group" aria-label={label}>
  {#each options as option (option.id)}
    <button type="button" aria-pressed={value === option.id} onclick={() => onpick(option.id)}>{option.label}</button>
  {/each}
</div>

<style>
  .seg { display: inline-flex; flex-wrap: wrap; justify-self: start; gap: 2px; padding: 2px; border: 1px solid var(--dp-border); border-radius: var(--dp-radius); background: var(--dp-sunken); }
  button { height: 24px; padding: 0 9px; border: 0; border-radius: var(--uifn-shape-tab-radius, calc(var(--dp-radius) - 2px)); background: transparent; color: var(--dp-muted); font-size: var(--dp-text-xs); cursor: pointer; }
  button:hover { color: var(--dp-strong); }
  button[aria-pressed="true"] { background: var(--dp-card); color: var(--dp-strong); box-shadow: 0 0 0 1px var(--dp-border); }
</style>
