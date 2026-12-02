<?php

/*
 * Bootstraps the application (Laravel-shaped, zero dependencies). Safe to require more than once:
 * every call returns the same Application instance.
 */

if (!defined('BASE_PATH')) {
    define('BASE_PATH', dirname(__DIR__));

    spl_autoload_register(static function (string $class): void {
        $map = [
            'App\\' => BASE_PATH . '/app/',
            'Database\\Seeders\\' => BASE_PATH . '/database/seeders/',
            'Database\\Factories\\' => BASE_PATH . '/database/factories/',
            'Tests\\' => BASE_PATH . '/tests/',
        ];
        foreach ($map as $prefix => $dir) {
            if (str_starts_with($class, $prefix)) {
                $file = $dir . str_replace('\\', '/', substr($class, strlen($prefix))) . '.php';
                if (is_file($file)) {
                    require_once $file;
                }
                return;
            }
        }
    });

    require_once BASE_PATH . '/app/Support/helpers.php';
    date_default_timezone_set('UTC');
}

return App\Foundation\Application::hasInstance()
    ? App\Foundation\Application::getInstance()
    : new App\Foundation\Application(BASE_PATH);
