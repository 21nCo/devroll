<script lang="ts">
  import Section from "../../lib/Section.svelte";

  // Placeholder quotes: replace with real, approved customer quotes before publishing.
  const testimonials = [
    { quote: "We deploy from the shell we already have open. Nobody asks where the dashboard is.", name: "Maya Lindqvist", role: "Platform lead, Northfold" },
    { quote: "A bad release went out on a Friday. One rollback command and we were done.", name: "Tomas Okafor", role: "Backend engineer, Parcelway" },
    { quote: "Every branch has a URL now, so design reviews happen before the merge.", name: "Irene Castell", role: "Engineering manager, Harbor & Pine" },
  ];
</script>

<Section id="testimonials" divided>
  <div class="flex flex-col gap-10">
    <div class="flex max-w-2xl flex-col gap-3">
      <h2 class="text-3xl font-medium tracking-tight md:text-4xl">Teams that stay in the shell.</h2>
      <p class="text-base text-muted md:text-lg">What changed after they moved their deploys to Relay.</p>
    </div>
    <ul class="grid gap-4 lg:grid-cols-3">
      {#each testimonials as testimonial (testimonial.name)}
        <li class="flex rounded-card border border-line bg-surface p-6">
          <figure class="flex flex-col gap-6">
            <blockquote class="text-lg font-medium tracking-tight">“{testimonial.quote}”</blockquote>
            <figcaption class="mt-auto flex flex-col gap-1 text-sm">
              <span>{testimonial.name}</span>
              <span class="text-muted">{testimonial.role}</span>
            </figcaption>
          </figure>
        </li>
      {/each}
    </ul>
  </div>
</Section>
