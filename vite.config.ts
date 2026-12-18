import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwind from "@tailwindcss/vite"
export default defineConfig({
  root: "apps/mission-control",
  plugins: [react(), tailwind()],
  build: { outDir: "../../dist/web", emptyOutDir: true },
})
