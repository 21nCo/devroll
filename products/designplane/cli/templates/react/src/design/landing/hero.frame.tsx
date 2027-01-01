import { ArrowRight } from "@phosphor-icons/react";

export default function Hero() {
  return (
    <section className="bg-white px-6 py-20 text-neutral-950 md:px-12 md:py-28">
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        <p className="text-sm font-medium text-neutral-500">A sample frame</p>
        <h1 className="max-w-3xl text-4xl font-medium tracking-tight md:text-6xl">Design in the code you ship.</h1>
        <p className="max-w-xl text-lg text-neutral-600">
          Every tile on the canvas is this file, rendered by your own dev server. Click an element, say what should
          change, and watch it update.
        </p>
        <div>
          <a href="#start" className="inline-flex items-center gap-2 rounded-full bg-neutral-950 px-5 py-3 text-sm font-medium text-white">
            Get started
            <ArrowRight weight="light" size={18} />
          </a>
        </div>
      </div>
    </section>
  );
}
