<?php

namespace App\Http\Controllers;

use App\Http\Request;
use App\Http\Response;

/** Serves resources/css/*.css and resources/js/*.js as-is (there is no asset build step). */
final class AssetController extends Controller
{
    public function css(Request $request, string $file): Response
    {
        return $this->serve('css', $file, 'text/css; charset=UTF-8');
    }

    public function js(Request $request, string $file): Response
    {
        return $this->serve('js', $file, 'text/javascript; charset=UTF-8');
    }

    private function serve(string $dir, string $file, string $type): Response
    {
        if (!preg_match('/^[A-Za-z0-9_.-]+\.' . $dir . '$/', $file) || !is_file($path = BASE_PATH . "/resources/$dir/$file")) {
            abort(404);
        }
        return new Response((string) file_get_contents($path), 200, ['Content-Type' => $type]);
    }
}
