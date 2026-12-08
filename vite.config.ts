import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// The build is a single self-contained index.html so it can be hosted anywhere.
export default defineConfig({ plugins: [viteSingleFile()] });
