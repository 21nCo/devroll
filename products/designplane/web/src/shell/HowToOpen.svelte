<script lang="ts">
  import Logo from "../ui/Logo.svelte";
</script>

<main class="grid h-full place-items-center bg-canvas p-6 text-fg">
  <div class="grid w-full max-w-96 gap-3">
    <Logo size={40} />
    <h1 class="m-0 text-lg font-semibold">Open it with designplane dev</h1>
    <p class="m-0 text-sm">This address alone does not open the canvas. In the project folder, run</p>
    <pre class="dp-code"><code>npx designplane dev --open</code></pre>
  </div>
</main>
