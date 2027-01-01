<script lang="ts">
  import Button from "./lib/Button.svelte";
  import Section from "./lib/Section.svelte";
</script>

<!-- The app itself. The canvas can show this page as a route tile next to the frames in src/design. -->
<main class="min-h-screen bg-ink">
  <Section>
    <div class="flex max-w-2xl flex-col gap-5">
      <p class="font-mono text-sm text-accent">relay</p>
      <h1 class="text-3xl font-medium tracking-tight md:text-5xl">Your deploys, in order.</h1>
      <p class="text-base text-muted md:text-lg">
        This is the app's home page. The landing page is still being designed: its sections are frames in
        <code class="font-mono text-fg">src/design/landing</code>.
      </p>
      <div class="flex flex-col gap-3 sm:flex-row">
        <Button href="#deploys">View deploys</Button>
        <Button href="#settings" variant="secondary">Settings</Button>
      </div>
    </div>
  </Section>
  <Section>
    <div id="deploys" class="flex max-w-2xl flex-col gap-3">
      <h2 class="text-xl font-medium tracking-tight">Deploys</h2>
      <ul class="flex flex-col gap-2 text-base text-muted">
        <li>main to production, live</li>
        <li>fix/login to preview, waiting for checks</li>
      </ul>
    </div>
  </Section>
  <Section>
    <div id="settings" class="flex max-w-2xl flex-col gap-3">
      <h2 class="text-xl font-medium tracking-tight">Settings</h2>
      <ul class="flex flex-col gap-2 text-base text-muted">
        <li>Production deploys need one approval</li>
        <li>Previews are removed after seven days</li>
      </ul>
    </div>
  </Section>
</main>
