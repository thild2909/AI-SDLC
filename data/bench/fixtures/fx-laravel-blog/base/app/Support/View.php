<?php

namespace App\Support;

/**
 * Renders resources/views/<dotted.name>.blade.php — plain PHP templates (the .blade.php suffix is kept for
 * familiarity; there is no Blade compiler). Conventions:
 *   <?= e($value) ?>                      escaped output (the ONLY way to print data)
 *   <?php $__extends = 'layouts.app'; ?>  render inside a layout, which prints <?= $slot ?>
 *   <?= component('comment', [...]) ?>    renders resources/views/components/comment.blade.php
 * Every view receives $errors (array<string, list<string>>) and $currentUser (?App\Models\User).
 */
final class View
{
    public static function path(string $name): string
    {
        return BASE_PATH . '/resources/views/' . str_replace('.', '/', $name) . '.blade.php';
    }

    public static function exists(string $name): bool
    {
        return is_file(self::path($name));
    }

    /** @param array<string, mixed> $data */
    public static function render(string $name, array $data = []): string
    {
        $file = self::path($name);
        if (!is_file($file)) {
            throw new \RuntimeException("View [$name] not found");
        }
        $request = app()->request();
        $data += [
            'errors' => $request?->session()->get('errors', []) ?? [],
            'currentUser' => $request?->user(),
        ];
        [$html, $extends, $vars] = (static function (string $__file, array $__data): array {
            extract($__data, EXTR_SKIP);
            $__extends = null;
            $__level = ob_get_level();
            ob_start();
            try {
                include $__file;
            } catch (\Throwable $e) {
                while (ob_get_level() > $__level) {
                    ob_end_clean();
                }
                throw $e;
            }
            $__html = (string) ob_get_clean();
            return [$__html, $__extends, get_defined_vars()];
        })($file, $data);
        if ($extends !== null) {
            $layoutData = $data;
            if (isset($vars['title'])) {
                $layoutData['title'] = $vars['title'];
            }
            $layoutData['slot'] = new HtmlString($html);
            return self::render($extends, $layoutData);
        }
        return $html;
    }
}
