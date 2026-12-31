import { Variants } from "@iterbar/react";
import { Button } from "../../lib/Button";

/** The call to action as a centred banner. */
function Banner() {
  return (
    <div className="flex flex-col items-center gap-6 rounded-card border border-line bg-surface px-6 py-12 text-center md:py-16">
      <h2 className="max-w-2xl text-3xl font-medium tracking-tight md:text-4xl">Your next deploy is five commands away.</h2>
      <p className="max-w-xl text-base text-muted">Free for one seat. No card needed.</p>
      <div className="flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
        <Button href="#start">Start free</Button>
        <Button href="#sales" variant="secondary">Talk to us</Button>
      </div>
    </div>
  );
}

/** The call to action as copy on the left and the first two commands on the right. */
function Split() {
  return (
    <div className="grid items-center gap-8 md:grid-cols-2 md:gap-12">
      <div className="flex flex-col gap-4">
        <h2 className="text-3xl font-medium tracking-tight md:text-4xl">Install Relay and deploy today.</h2>
        <p className="text-base text-muted">Free for one seat. No card needed.</p>
        <div>
          <Button href="#start">Start free</Button>
        </div>
      </div>
      <div className="overflow-x-auto rounded-card border border-line bg-surface px-5 py-6 font-mono text-sm">
        <p className="flex gap-3 whitespace-nowrap">
          <span className="text-accent" aria-hidden="true">$</span>
          <span>relay login</span>
        </p>
        <p className="flex gap-3 whitespace-nowrap">
          <span className="text-accent" aria-hidden="true">$</span>
          <span>relay deploy</span>
        </p>
      </div>
    </div>
  );
}

/** One slot, two layouts. The canvas shows each variant as a tile of its own. */
export default function Cta() {
  return (
    <section className="border-t border-line bg-ink px-5 py-14 text-fg md:px-10 md:py-20">
      <div className="mx-auto w-full max-w-6xl">
        <Variants
          slot="cta"
          default="banner"
          variants={{ banner: Banner, split: Split }}
          descriptions={{ banner: "Centred banner with two buttons", split: "Copy beside a terminal" }}
        />
      </div>
    </section>
  );
}
