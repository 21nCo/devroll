<script lang="ts">
  import { startCommand } from "../lib/start-command";
  import Logo from "../ui/Logo.svelte";
</script>

<main class="grid h-full place-items-center bg-canvas p-6 text-fg">
  <div class="grid w-full max-w-96 gap-3">
    <Logo size={40} />
    <h1 class="m-0 text-lg font-semibold">{startCommand() ? "Open it with its start command" : "Open it with designplane dev"}</h1>
    <p class="m-0 text-sm">This address alone does not open the canvas. {startCommand() ? "In a terminal, run" : "In the project folder, run"}</p>
    <pre class="dp-code whitespace-pre-wrap break-all select-all"><code>{startCommand() ?? "npx designplane dev --open"}</code></pre>
    <p class="m-0 text-sm">The command opens the canvas in your default browser. To use this browser instead, copy the address the command prints and open it here. That address stays the same, so you can keep it as a bookmark.</p>
  </div>
</main>
