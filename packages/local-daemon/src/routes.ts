import type { LocalDaemonInfo, LocalRouteContext, RouteMatch, StartLocalDaemonOptions } from "./daemon.js";

export interface RouteEndpoint {
  readonly method: string;
  /**
   * A path of `/`-separated segments. `:name` matches one segment and `*name`, allowed only as the last segment,
   * matches the rest of the path (which may be empty).
   */
  readonly path: string;
}

export type RouteParams = Readonly<Record<string, string>>;

export type RouteHandler<Info extends LocalDaemonInfo = LocalDaemonInfo> = (
  context: LocalRouteContext<Info>,
  params: RouteParams,
) => Promise<void> | void;

/** A set of endpoints and their handlers, mounted under an optional path prefix. */
export interface RouteModule<Info extends LocalDaemonInfo = LocalDaemonInfo, Name extends string = string> {
  /** Starts with `/` and does not end with one, such as `/iteration`. */
  readonly prefix?: string;
  readonly endpoints: Readonly<Record<Name, RouteEndpoint>>;
  readonly handlers: Readonly<Record<Name, RouteHandler<Info>>>;
}

/** The route a composed table found: which endpoint, and the handler that answers it. */
export interface ComposedRoute<Info extends LocalDaemonInfo = LocalDaemonInfo> {
  /** `<prefix>:<endpoint name>`, for logs. */
  readonly name: string;
  readonly handler: RouteHandler<Info>;
}

export type ComposedRoutes<Info extends LocalDaemonInfo = LocalDaemonInfo> =
  StartLocalDaemonOptions<ComposedRoute<Info>, Info>["routes"];

type Segment =
  | { readonly kind: "static"; readonly value: string }
  | { readonly kind: "param"; readonly name: string }
  | { readonly kind: "rest"; readonly name: string };

interface CompiledRoute<Info extends LocalDaemonInfo> {
  readonly route: ComposedRoute<Info>;
  readonly method: string;
  readonly segments: readonly Segment[];
  /** The path with parameter names removed: two routes with the same shape answer the same paths. */
  readonly shape: string;
  /** Sorts a more specific path first: a fixed segment before a parameter before the rest of the path. */
  readonly rank: string;
}

/** Checks that a module's handlers cover exactly its endpoints, and gives the module its type. */
export function defineRoutes<const Endpoints extends Readonly<Record<string, RouteEndpoint>>, Info extends LocalDaemonInfo = LocalDaemonInfo>(
  module: {
    readonly prefix?: string;
    readonly endpoints: Endpoints;
    readonly handlers: { readonly [Name in keyof Endpoints]: RouteHandler<Info> };
  },
): RouteModule<Info, keyof Endpoints & string> {
  return module as RouteModule<Info, keyof Endpoints & string>;
}

function parsePath(path: string, label: string): Segment[] {
  if (!path.startsWith("/")) throw new Error(`Route ${label} must have a path that starts with "/": ${JSON.stringify(path)}`);
  const parts = path === "/" ? [] : path.slice(1).split("/");
  const names = new Set<string>();
  return parts.map((part, index): Segment => {
    const marker = part[0];
    if (marker !== ":" && marker !== "*") {
      if (part === "") throw new Error(`Route ${label} has an empty path segment: ${JSON.stringify(path)}`);
      return { kind: "static", value: part };
    }
    const name = part.slice(1);
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) throw new Error(`Route ${label} has an invalid parameter name: ${JSON.stringify(part)}`);
    if (names.has(name)) throw new Error(`Route ${label} names the parameter ${name} twice`);
    names.add(name);
    if (marker === ":") return { kind: "param", name };
    if (index !== parts.length - 1) throw new Error(`Route ${label} may use ${part} only as its last segment`);
    return { kind: "rest", name };
  });
}

function decode(part: string): string | null {
  try {
    const value = decodeURIComponent(part);
    // An encoded separator or NUL would let one segment stand for another path.
    return /[/\\\0]/.test(value) ? null : value;
  } catch {
    return null;
  }
}

function matchSegments(segments: readonly Segment[], parts: readonly string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (const [index, segment] of segments.entries()) {
    if (segment.kind === "rest") {
      const rest = parts.slice(index).map(decode);
      if (rest.some((value) => value === null || value === "")) return null;
      params[segment.name] = rest.join("/");
      return params;
    }
    const part = parts[index];
    if (part === undefined) return null;
    if (segment.kind === "static") {
      if (part !== segment.value) return null;
      continue;
    }
    const value = decode(part);
    if (value === null || value === "") return null;
    params[segment.name] = value;
  }
  return parts.length === segments.length ? params : null;
}

/**
 * Merges route modules into the `routes` object of a local daemon. Two endpoints that answer the same method and
 * path shape are refused here, when the table is built. A path that several endpoints match goes to the most
 * specific one, and a known path asked with another method answers `method_not_allowed` with the methods it has.
 */
export function composeRoutes<Info extends LocalDaemonInfo = LocalDaemonInfo>(
  modules: ReadonlyArray<RouteModule<Info>>,
): ComposedRoutes<Info> {
  const compiled: CompiledRoute<Info>[] = [];
  const taken = new Map<string, string>();
  for (const module of modules) {
    const prefix = module.prefix ?? "";
    if (prefix !== "" && (!prefix.startsWith("/") || prefix.endsWith("/"))) {
      throw new Error(`A route prefix must start with "/" and not end with one: ${JSON.stringify(prefix)}`);
    }
    for (const [endpointName, endpoint] of Object.entries<RouteEndpoint>(module.endpoints)) {
      const name = `${prefix}:${endpointName}`;
      const handler = (module.handlers as Readonly<Record<string, RouteHandler<Info> | undefined>>)[endpointName];
      if (typeof handler !== "function") throw new Error(`Route ${name} has no handler`);
      const segments = parsePath(prefix !== "" && endpoint.path === "/" ? prefix : `${prefix}${endpoint.path}`, name);
      const shape = `/${segments.map((segment) => (segment.kind === "static" ? segment.value : segment.kind === "param" ? ":" : "*")).join("/")}`;
      const key = `${endpoint.method} ${shape}`;
      const other = taken.get(key);
      if (other !== undefined) throw new Error(`Routes ${other} and ${name} both answer ${key}`);
      taken.set(key, name);
      const rank = segments.map((segment) => (segment.kind === "static" ? "0" : segment.kind === "param" ? "1" : "2")).join("");
      compiled.push({ route: { name, handler }, method: endpoint.method, segments, shape, rank });
    }
  }
  // Of two paths that agree so far the shorter comes first: the longer one can match its path only with an empty rest.
  compiled.sort((left, right) => (left.rank < right.rank ? -1 : left.rank > right.rank ? 1 : 0));

  return {
    match(method, pathname): RouteMatch<ComposedRoute<Info>> {
      if (!pathname.startsWith("/")) return { kind: "not_found" };
      const parts = pathname === "/" ? [] : pathname.slice(1).split("/");
      let shape: string | undefined;
      const allow: string[] = [];
      for (const candidate of compiled) {
        if (shape !== undefined && candidate.shape !== shape) continue;
        const params = matchSegments(candidate.segments, parts);
        if (!params) continue;
        if (candidate.method === method) return { kind: "found", name: candidate.route, params };
        shape = candidate.shape;
        allow.push(candidate.method);
      }
      return shape === undefined ? { kind: "not_found" } : { kind: "method_not_allowed", allow };
    },
    handle: (route, context) => route.handler(context, context.params),
  };
}
