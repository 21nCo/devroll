import { Button } from "../../lib/Button";

const STATS = [
  { value: "5", label: "commands from login to production" },
  { value: "40 s", label: "median deploy" },
  { value: "1 click", label: "to roll back" },
];

export default function Hero() {
  return (
    <section className="bg-ink px-5 py-14 text-fg md:px-10 md:py-24">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-10">
        <div className="flex max-w-3xl flex-col gap-6">
          <p className="font-mono text-sm text-accent">Relay 2.0 is out</p>
          <h1 className="text-4xl font-medium tracking-tight md:text-5xl xl:text-6xl">
            Ship from your terminal, not a dashboard.
          </h1>
          <p className="max-w-xl text-base text-muted md:text-lg">
            Link a project, push to staging, watch the logs and promote the build you tested, all without leaving
            the shell.
          </p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button href="#start">Start free</Button>
            <Button href="#docs" variant="secondary">Read the docs</Button>
          </div>
        </div>
        <dl className="grid gap-4 border-t border-line pt-8 sm:grid-cols-3">
          {STATS.map((stat) => (
            <div key={stat.label} className="flex flex-col gap-1">
              <dt className="text-sm text-subtle">{stat.label}</dt>
              <dd className="text-2xl font-medium tracking-tight md:text-3xl">{stat.value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  );
}
