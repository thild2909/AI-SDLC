<?php

namespace Tests\Feature;

use Tests\TestCase;

final class LayoutTest extends TestCase
{
    protected bool $seed = true;

    public function testHamburgerControlsTheMenu(): void
    {
        $this->get('/')->assertOk()
            ->assertSee('aria-controls="site-menu"', false)
            ->assertSee('aria-expanded="false"', false)
            ->assertSee('id="site-menu"', false);
    }

    public function testThemeIsAppliedBeforeFirstPaint(): void
    {
        $html = $this->get('/')->content();
        $head = substr($html, 0, (int) strpos($html, '</head>'));
        $this->assertStringContainsString("localStorage.getItem('theme')", $head);
        $this->assertStringContainsString('prefers-color-scheme: dark', $head);
        $this->assertTrue(strpos($head, '<script>') < strpos($head, 'rel="stylesheet"'), 'theme script must run before the stylesheet loads');
    }

    public function testDarkPaletteIsDefined(): void
    {
        $this->get('/css/app.css')->assertOk()->assertSee('html.dark');
    }
}
