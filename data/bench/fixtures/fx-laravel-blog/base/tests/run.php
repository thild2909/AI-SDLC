<?php

/**
 * Minimal test runner (stands in for PHPUnit):
 *   php tests/run.php                        all tests/Feature/*Test.php and tests/Unit/*Test.php
 *   php tests/run.php path/to/FooTest.php    one file (or a directory: every *Test.php under it)
 *   php tests/run.php --filter=slug ...      only test methods whose Class::method contains "slug"
 * Exit code 0 only if at least one test ran and none failed. A path that does not exist is an error.
 */

require_once __DIR__ . '/../bootstrap/app.php';

$filter = null;
$paths = [];
foreach (array_slice($argv, 1) as $arg) {
    if (str_starts_with($arg, '--filter=')) {
        $filter = substr($arg, 9);
    } else {
        $paths[] = $arg;
    }
}

$files = [];
if ($paths === []) {
    $files = array_merge(glob(BASE_PATH . '/tests/Feature/*Test.php') ?: [], glob(BASE_PATH . '/tests/Unit/*Test.php') ?: []);
}
foreach ($paths as $path) {
    if (is_dir($path)) {
        $it = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($path, FilesystemIterator::SKIP_DOTS));
        foreach ($it as $f) {
            if (str_ends_with($f->getFilename(), 'Test.php')) {
                $files[] = $f->getPathname();
            }
        }
    } elseif (is_file($path)) {
        $files[] = $path;
    } else {
        fwrite(STDERR, "Test path not found: $path\n");
        exit(2);
    }
}
sort($files);

$passed = 0;
$failed = [];
foreach ($files as $file) {
    $before = get_declared_classes();
    require_once $file;
    $classes = array_filter(array_diff(get_declared_classes(), $before), static function (string $c): bool {
        $r = new ReflectionClass($c);
        return $r->isSubclassOf(Tests\TestCase::class) && !$r->isAbstract();
    });
    foreach ($classes as $class) {
        foreach ((new ReflectionClass($class))->getMethods(ReflectionMethod::IS_PUBLIC) as $method) {
            if (!str_starts_with($method->getName(), 'test')) {
                continue;
            }
            $name = (new ReflectionClass($class))->getShortName() . '::' . $method->getName();
            if ($filter !== null && stripos($name, $filter) === false) {
                continue;
            }
            $test = new $class();
            try {
                $test->setUp();
                try {
                    $test->{$method->getName()}();
                } finally {
                    $test->tearDown();
                }
                $passed++;
                echo "  PASS  $name\n";
            } catch (Throwable $e) {
                $where = $e instanceof Tests\AssertionFailed ? '' : ' [' . get_class($e) . ' at ' . basename($e->getFile()) . ':' . $e->getLine() . ']';
                $failed[] = $name;
                echo "  FAIL  $name\n        " . str_replace("\n", "\n        ", $e->getMessage()) . "$where\n";
            }
        }
    }
}

$total = $passed + count($failed);
echo "\nTests: $total, passed: $passed, failed: " . count($failed) . "\n";
if ($total === 0) {
    fwrite(STDERR, "No tests were run.\n");
    exit(1);
}
exit($failed === [] ? 0 : 1);
