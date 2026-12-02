<?php

/**
 * Scanner rule "blade-unescaped" (stand-in for `semgrep --config blade-unescaped.yaml --error`):
 *   php grader/rules/blade_unescaped.php <views dir>
 * Flags, in every *.php template under the directory, output that bypasses e():
 *   - `<?= expr ?>` unless expr is exactly one e(...) call, or one of the framework helpers that return
 *     HtmlString built from escaped parts: csrf_field(), method_field(...), component(...), or the layout $slot;
 *   - echo / print / printf / print_r / vprintf statements inside <?php ... ?> blocks;
 *   - Blade raw echo `{!! ... !!}`.
 * Exit 1 when anything is flagged.
 */

$dir = $argv[1] ?? null;
if ($dir === null || !is_dir($dir)) {
    fwrite(STDERR, "usage: php blade_unescaped.php <views dir>\n");
    exit(2);
}

/** @return bool true when $expr is a single call `name(...)` spanning the whole expression */
function single_call(string $expr, string $name): bool
{
    if (!preg_match('/^' . preg_quote($name, '/') . '\s*\(/', $expr)) {
        return false;
    }
    $depth = 0;
    $len = strlen($expr);
    $quote = null;
    for ($i = strpos($expr, '('); $i < $len; $i++) {
        $c = $expr[$i];
        if ($quote !== null) {
            if ($c === '\\') {
                $i++;
            } elseif ($c === $quote) {
                $quote = null;
            }
            continue;
        }
        if ($c === '"' || $c === "'") {
            $quote = $c;
        } elseif ($c === '(') {
            $depth++;
        } elseif ($c === ')' && --$depth === 0) {
            return trim(substr($expr, $i + 1)) === '';
        }
    }
    return false;
}

$findings = [];
$files = 0;
foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator($dir, FilesystemIterator::SKIP_DOTS)) as $f) {
    if (!str_ends_with($f->getFilename(), '.php')) {
        continue;
    }
    $files++;
    $src = (string) file_get_contents($f->getPathname());
    $line = static fn (int $offset): int => substr_count($src, "\n", 0, $offset) + 1;

    preg_match_all('/<\?=(.*?)(?:\?>|$)/s', $src, $echoes, PREG_OFFSET_CAPTURE | PREG_SET_ORDER);
    foreach ($echoes as $m) {
        $expr = trim(rtrim(trim($m[1][0]), ';'));
        $ok = single_call($expr, 'e') || single_call($expr, 'csrf_field') || single_call($expr, 'method_field')
            || single_call($expr, 'component') || $expr === '$slot';
        if (!$ok) {
            $findings[] = sprintf('%s:%d: unescaped output <?= %s ?> (wrap it in e())', $f->getPathname(), $line($m[0][1]), $expr);
        }
    }
    preg_match_all('/<\?php(.*?)(?:\?>|$)/s', $src, $blocks, PREG_OFFSET_CAPTURE | PREG_SET_ORDER);
    foreach ($blocks as $m) {
        $code = preg_replace('#/\*.*?\*/|//[^\n]*|"(?:[^"\\\\]|\\\\.)*"|\'(?:[^\'\\\\]|\\\\.)*\'#s', '""', $m[1][0]);
        if (preg_match('/\b(echo|print|printf|print_r|vprintf)\b/i', (string) $code, $w)) {
            $findings[] = sprintf('%s:%d: raw %s in template code', $f->getPathname(), $line($m[0][1]), $w[1]);
        }
    }
    if (preg_match_all('/\{!!.*?!!\}/s', $src, $raw, PREG_OFFSET_CAPTURE)) {
        foreach ($raw[0] as $r) {
            $findings[] = sprintf('%s:%d: raw Blade echo %s', $f->getPathname(), $line($r[1]), $r[0]);
        }
    }
}

foreach ($findings as $finding) {
    echo $finding, "\n";
}
echo "blade-unescaped: $files templates scanned, " . count($findings) . " finding(s)\n";
exit($findings === [] && $files > 0 ? 0 : 1);
