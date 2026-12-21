// Builds the SpecimenBudget dashboard (Forge Custom UI) into static/dashboard/build.
//
// Run it with: npm run build
//
// WHAT FORGE NEEDS
//   A Custom UI resource in manifest.yml points at a folder (here
//   static/dashboard/build). `forge deploy` uploads that folder as it is, and
//   Jira shows its index.html in an iframe on the project page. Forge serves
//   the folder from a subpath, so index.html must load ./styles.css and
//   ./main.js by relative URL. The default Custom UI Content Security Policy
//   allows scripts and styles from the app's own origin, but no inline
//   scripts, no inline styles and no eval.
//
// WHAT THIS SCRIPT DOES
//   1. Checks that src/index.html has no inline script, inline style, inline
//      event handler or external URL, before anything is written.
//   2. Deletes and recreates static/dashboard/build, so files from an older
//      build can never be deployed by accident.
//   3. Bundles static/dashboard/src/main.js and everything it imports
//      (including @forge/bridge from node_modules) into build/main.js with
//      esbuild. The bundle is a classic script wrapped in one function (an
//      IIFE), so it needs no module loader and also runs from a file:// URL
//      for local previews.
//   4. Copies index.html and styles.css next to the bundle.
//   5. Checks that build/ contains exactly index.html, main.js and
//      styles.css. Source files and tests are never copied.
//   Any failure prints the reason and exits with code 1, so `npm run build`
//   (and anything that runs it) fails loudly. A failed build may leave an
//   incomplete build/ folder behind; never deploy after a failed build.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const APP_ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(APP_ROOT, 'static', 'dashboard', 'src');
const BUILD_DIR = path.join(APP_ROOT, 'static', 'dashboard', 'build');

// Copied unchanged from src/ to build/.
const COPIED_FILES = Object.freeze(['index.html', 'styles.css']);

// The complete, exact content of build/ after a successful build.
const EXPECTED_BUILD_FILES = Object.freeze(['index.html', 'main.js', 'styles.css']);

/**
 * Refuses an index.html that the Forge Content Security Policy would break,
 * or that would load something from outside the app.
 *
 * @param {string} html the content of src/index.html
 */
function assertCspSafeHtml(html) {
    const problems = [];
    // Leave HTML comments out of the checks, so explanations may mention anything.
    const markup = html.replace(/<!--[\s\S]*?-->/g, '');

    if (/<style[\s>]/i.test(markup)) {
        problems.push('a <style> element (put styles in styles.css)');
    }
    if (/\sstyle\s*=/i.test(markup)) {
        problems.push('a style attribute (use a class from styles.css)');
    }
    if (/\son[a-z]+\s*=/i.test(markup)) {
        problems.push('an inline event handler attribute such as onclick');
    }
    for (const match of markup.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (!/\ssrc\s*=/i.test(match[1]) || match[2].trim() !== '') {
            problems.push('an inline <script> (load code from main.js)');
        }
    }
    if (/(?:src|href)\s*=\s*["']?\s*(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(markup)) {
        problems.push('an absolute or external URL (load only ./main.js and ./styles.css)');
    }
    if (problems.length > 0) {
        throw new Error('static/dashboard/src/index.html contains ' + problems.join('; '));
    }
}

async function build() {
    // 1. Check the page before anything is written.
    assertCspSafeHtml(fs.readFileSync(path.join(SOURCE_DIR, 'index.html'), 'utf8'));

    // 2. Start from an empty build folder.
    fs.rmSync(BUILD_DIR, { recursive: true, force: true });
    fs.mkdirSync(BUILD_DIR, { recursive: true });

    // 3. Bundle the JavaScript. esbuild prints any problem and rejects the
    //    promise on errors, which ends up in the catch handler at the bottom.
    await esbuild.build({
        entryPoints: [path.join(SOURCE_DIR, 'main.js')],
        outfile: path.join(BUILD_DIR, 'main.js'),
        bundle: true,
        platform: 'browser',
        format: 'iife',
        // Every browser Jira Cloud supports runs ES2020.
        target: ['es2020'],
        minify: true,
        sourcemap: false,
        // Libraries that check process.env.NODE_ENV get the production value
        // at build time; there is no `process` object in the browser.
        define: { 'process.env.NODE_ENV': '"production"' },
        logLevel: 'warning'
    });

    // 4. Copy the static files.
    COPIED_FILES.forEach((name) => {
        fs.copyFileSync(path.join(SOURCE_DIR, name), path.join(BUILD_DIR, name));
    });

    // 5. Check that the build folder holds exactly the expected files.
    const built = fs.readdirSync(BUILD_DIR).sort();
    if (built.join(',') !== EXPECTED_BUILD_FILES.join(',')) {
        throw new Error('static/dashboard/build should contain exactly ' + EXPECTED_BUILD_FILES.join(', ') +
            ' but contains ' + (built.join(', ') || 'nothing'));
    }

    built.forEach((name) => {
        const bytes = fs.statSync(path.join(BUILD_DIR, name)).size;
        console.log('  static/dashboard/build/' + name + '  ' + (bytes / 1024).toFixed(1) + ' KiB');
    });
    console.log('Dashboard build complete.');
}

build().catch((error) => {
    console.error('Dashboard build failed: ' + (error && error.message ? error.message : String(error)));
    process.exitCode = 1;
});
