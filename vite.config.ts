// Same plugin order as Risen's build preset: tailwind, paths, start, nitro, react.
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import tsConfigPaths from "vite-tsconfig-paths";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { nitro } from "nitro/vite";
import viteReact from "@vitejs/plugin-react";

export default defineConfig(({ command }) => ({
  plugins: [
    tailwindcss(),
    tsConfigPaths({ projects: ["./tsconfig.json"] }),
    tanstackStart(),
    // Packaging for the host (Vercel picks its preset automatically). Build only,
    // as in Risen's preset: in `vite dev` it leaves requests hanging.
    ...(command === "build" ? [nitro()] : []),
    viteReact(),
  ],
}));
