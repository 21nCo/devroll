import "@21n/fonts/styles.css";
import "./app.css";
import { mount } from "svelte";
import { createReviewClient } from "./lib/api";
import { createHostClient } from "./settings/api";
import Shell from "./shell/Shell.svelte";

mount(Shell, { target: document.getElementById("app")!, props: { client: createReviewClient(), hostClient: createHostClient() } });
