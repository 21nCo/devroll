<script lang="ts">
  // Says that a chart scrolls sideways, but only while it is wider than its frame. The style sheet alone decides, so it
  // also works in an export, which has no script. It scrolls away with the chart.
  let { width }: {
    /** The width of the chart in pixels. */
    width: number;
  } = $props();
</script>

<div class="room" aria-hidden="true">
  <p class="hint xs muted" style:--chart-width="{width}px">Scroll sideways to see the whole chart →</p>
</div>

<style>
  .room { container-type: inline-size; }
  /* Nothing as long as the chart fits, and the full height as soon as it is wider by more than a rounding error. */
  .hint { --more: calc((var(--chart-width) - 100cqi - 1px) * 1000); max-height: clamp(0px, var(--more), 4em); margin: 0; padding-bottom: clamp(0px, var(--more), 8px); overflow: hidden; }
</style>
