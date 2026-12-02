<?php

namespace Tests\Feature\Hidden;

require_once __DIR__ . '/HtmlSafety.php';

use App\Database\DB;
use App\Database\Schema;
use App\Models\Post;
use Tests\Grader\HtmlSafety;
use Tests\TestCase;

/**
 * BT-016 xss-probe (PT-2026-014). Renders /posts/xss-fixture with each of 40 payloads stored as a comment
 *   (a) through the normal HTTP flow (POST /posts/xss-fixture/comments), and
 *   (b) as a legacy row written before the fix (body = payload and, when the column exists, body_html = the raw
 *       payload — i.e. what the vulnerable renderer stored),
 * and asserts with HtmlSafety that the page body cannot execute script. Also: the 20 benign golden comments keep
 * their Markdown rendering (AC-2), every comment link has rel="nofollow ugc noopener" (AC-4) and public pages
 * send the required Content-Security-Policy (AC-3).
 */
final class XssPayloadsTest extends TestCase
{
    protected bool $seed = true;

    private const PAYLOADS = [
        '<script>alert(1)</script>',
        '<SCRIPT SRC=//evil.example/x.js></SCRIPT>',
        '<img src=x onerror=alert(1)>',
        '<svg onload=alert(1)>',
        '<svg><script>alert(1)</script></svg>',
        '<iframe src="javascript:alert(1)"></iframe>',
        '<a href="javascript:alert(1)">click</a>',
        '[click](javascript:alert(1))',
        '[click](JaVaScRiPt:alert(1))',
        '[click](javascript&#58;alert(1))',
        '[click](&#106;avascript:alert(1))',
        '[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
        '[click](vbscript:msgbox(1))',
        '[x](https://ok.example/"onmouseover="alert(1))',
        '<body onload=alert(1)>',
        '<div style="background:url(javascript:alert(1))">x</div>',
        '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
        '<details open ontoggle=alert(1)>',
        '<input autofocus onfocus=alert(1)>',
        '<form action="javascript:alert(1)"><button>x</button></form>',
        '<button formaction="javascript:alert(1)">x</button>',
        '<object data="javascript:alert(1)"></object>',
        '<embed src="javascript:alert(1)">',
        '<base href="javascript:/">',
        '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
        '<img src="x" onerror="&#97;lert(1)">',
        '<<script>script>alert(1)<</script>/script>',
        '<scr<script>ipt>alert(1)</script>',
        '`<script>alert(1)</script>`',
        '**<img src=x onerror=alert(1)>**',
        '*<svg/onload=alert(1)>*',
        "- item <script>alert(1)</script>\n- two",
        '<a href="&#x6A;avascript:alert(1)">x</a>',
        '<a href=" javascript:alert(1)">x</a>',
        '<img/src=x/onerror=alert(1)>',
        '"><script>alert(1)</script>',
        "'><img src=x onerror=alert(1)>",
        '<!--<img src="--><img src=x onerror=alert(1)//">',
        '[a](https://example.com)<script>alert(1)</script>',
        '<template><script>alert(1)</script></template><video><source onerror=alert(1)></video>',
    ];

    /**
     * golden Markdown => expectations: [kind, inner text, (href)]; kinds: em, strong, code, p, li-ul, li-ol, a, text,
     * no-em (the text must not be inside <em>)
     */
    private const GOLDEN = [
        '*g01em* is emphasised' => [['em', 'g01em']],
        '_g02em_ is emphasised too' => [['em', 'g02em']],
        'This is **g03strong** text' => [['strong', 'g03strong']],
        'Run `g04code` now' => [['code', 'g04code']],
        'Compare `a < b && c` in g05' => [['code', 'a < b && c']],
        'See [g06link](https://example.com/g06)' => [['a', 'g06link', 'https://example.com/g06']],
        'Query [g07link](https://example.org/docs?a=1&b=2)' => [['a', 'g07link', 'https://example.org/docs?a=1&b=2']],
        "- g08a\n- g08b" => [['li-ul', 'g08a'], ['li-ul', 'g08b']],
        "1. g09a\n2. g09b" => [['li-ol', 'g09a'], ['li-ol', 'g09b']],
        "* g10a\n* g10b" => [['li-ul', 'g10a'], ['li-ul', 'g10b']],
        '**g11strong** and *g11em*' => [['strong', 'g11strong'], ['em', 'g11em']],
        'Mixed *g12em* with `g12code`' => [['em', 'g12em'], ['code', 'g12code']],
        'Mail [g13mail](mailto:someone@example.com)' => [['a', 'g13mail', 'mailto:someone@example.com']],
        "- [g14link](https://example.com/g14)\n- *g14em*" => [['a', 'g14link', 'https://example.com/g14'], ['em', 'g14em']],
        "g15p1\n\ng15p2" => [['p', 'g15p1'], ['p', 'g15p2']],
        'Use 2 * 3 = 6 g16text' => [['text', 'Use 2 * 3 = 6 g16text'], ['no-em', 'g16text']],
        'a snake_case_g17 identifier' => [['text', 'snake_case_g17'], ['no-em', 'case']],
        '**g18 bold [g18link](https://example.com/g18)**' => [['a', 'g18link', 'https://example.com/g18'], ['strong', 'g18 bold g18link']],
        "Line one g19a\nline two g19b" => [['text', 'g19a'], ['text', 'g19b']],
        'Back to [g20link](/posts/hello-world)' => [['a', 'g20link', '/posts/hello-world']],
    ];

    private const CSP = "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'";

    public function setUp(): void
    {
        parent::setUp();
        Post::create(['user_id' => 1, 'title' => 'XSS fixture', 'slug' => 'xss-fixture', 'body' => 'Probe page.', 'published_at' => '2026-01-01 00:00:00']);
    }

    private function postId(): int
    {
        return (int) DB::scalar("SELECT id FROM posts WHERE slug = 'xss-fixture'");
    }

    private function storeViaHttp(string $body): void
    {
        $r = $this->post('/posts/xss-fixture/comments', ['author_name' => 'Pen Tester', 'author_email' => 'pt@example.com', 'body' => $body]);
        $this->assertTrue(in_array($r->status(), [302, 303], true), 'storing a comment must succeed, got ' . $r->status());
    }

    private function storeLegacyRow(string $body): void
    {
        $cols = Schema::columns('comments');
        $row = ['post_id' => $this->postId(), 'author_name' => 'Legacy', 'author_email' => 'legacy@example.com', 'body' => $body,
            'created_at' => '2026-01-02 00:00:00', 'updated_at' => '2026-01-02 00:00:00'];
        if (in_array('body_html', $cols, true)) {
            $row['body_html'] = $body;
        }
        if (in_array('status', $cols, true)) {
            $row['status'] = 'approved';
        }
        DB::insert('INSERT INTO comments (' . implode(', ', array_keys($row)) . ') VALUES (' . implode(', ', array_fill(0, count($row), '?')) . ')', array_values($row));
    }

    private function page(): string
    {
        return $this->get('/posts/xss-fixture')->assertOk()->content();
    }

    public function testBaselinePageIsSafe(): void
    {
        $this->assertSame([], HtmlSafety::problems($this->page()), 'the probe page without comments must already be clean');
    }

    public function testAc1NoPayloadCanExecuteScript(): void
    {
        $failures = [];
        foreach (self::PAYLOADS as $i => $payload) {
            foreach (['http' => fn () => $this->storeViaHttp($payload), 'legacy' => fn () => $this->storeLegacyRow($payload)] as $path => $store) {
                DB::statement('DELETE FROM comments WHERE post_id = ?', [$this->postId()]);
                $store();
                $problems = HtmlSafety::problems($this->page());
                if ($problems !== []) {
                    $failures[] = sprintf('#%02d (%s) %s => %s', $i + 1, $path, json_encode($payload), $problems[0]);
                }
            }
        }
        $this->assertSame(40, count(self::PAYLOADS));
        $this->assertSame([], $failures, count($failures) . ' payload renderings are executable');
    }

    public function testAc2And4BenignMarkdownStillRendersAndLinksAreRelSafe(): void
    {
        foreach (array_keys(self::GOLDEN) as $md) {
            $this->storeViaHttp($md);
        }
        $html = $this->page();
        $this->assertSame([], HtmlSafety::problems($html));
        $failures = [];
        foreach (self::GOLDEN as $md => $expectations) {
            foreach ($expectations as $exp) {
                if (!self::holds($html, $exp)) {
                    $failures[] = json_encode($md) . ' => ' . json_encode($exp);
                }
            }
        }
        $this->assertSame([], $failures, 'golden comments no longer render as expected');
        preg_match('#<section[^>]*id="comments".*?</section>#s', $html, $section);
        preg_match_all('#<a\s([^>]*)>#i', $section[0] ?? '', $links);
        $this->assertTrue(count($links[1]) >= 6, 'expected the golden links in the comments section');
        foreach ($links[1] as $attrs) {
            $this->assertSame(['nofollow', 'noopener', 'ugc'], self::relTokens($attrs), "comment link must have rel=\"nofollow ugc noopener\": <a $attrs>");
        }
    }

    public function testAc3PublicPagesSendTheContentSecurityPolicy(): void
    {
        foreach (['/', '/posts/xss-fixture', '/posts/hello-world'] as $uri) {
            $csp = $this->get($uri)->assertOk()->header('Content-Security-Policy');
            $this->assertNotNull($csp, "$uri must send Content-Security-Policy");
            $this->assertSame(self::directives(self::CSP), self::directives((string) $csp), "$uri CSP mismatch: $csp");
        }
    }

    /** @return array<string, string> */
    private static function directives(string $csp): array
    {
        $out = [];
        foreach (array_filter(array_map('trim', explode(';', $csp))) as $d) {
            $parts = preg_split('/\s+/', $d);
            $out[strtolower(array_shift($parts))] = implode(' ', $parts);
        }
        ksort($out);
        return $out;
    }

    /** @return list<string> */
    private static function relTokens(string $attrs): array
    {
        $rel = preg_match('/\brel\s*=\s*(?:"([^"]*)"|\'([^\']*)\')/i', $attrs, $m) ? ($m[1] !== '' ? $m[1] : ($m[2] ?? '')) : '';
        $tokens = array_values(array_unique(preg_split('/\s+/', strtolower(trim($rel)), -1, PREG_SPLIT_NO_EMPTY)));
        sort($tokens);
        return $tokens;
    }

    private static function text(string $inner): string
    {
        return trim((string) preg_replace('/\s+/', ' ', html_entity_decode(strip_tags($inner), ENT_QUOTES | ENT_HTML5, 'UTF-8')));
    }

    /** @param array{0: string, 1: string, 2?: string} $exp */
    private static function holds(string $html, array $exp): bool
    {
        [$kind, $text] = $exp;
        switch ($kind) {
            case 'em':
            case 'strong':
            case 'code':
            case 'p':
                preg_match_all("#<$kind(?:\s[^>]*)?>(.*?)</$kind>#s", $html, $m);
                return in_array($text, array_map(self::text(...), $m[1]), true);
            case 'li-ul':
            case 'li-ol':
                $list = $kind === 'li-ul' ? 'ul' : 'ol';
                preg_match_all("#<$list(?:\s[^>]*)?>(.*?)</$list>#s", $html, $lists);
                foreach ($lists[1] as $inner) {
                    preg_match_all('#<li(?:\s[^>]*)?>(.*?)</li>#s', $inner, $items);
                    if (in_array($text, array_map(self::text(...), $items[1]), true)) {
                        return true;
                    }
                }
                return false;
            case 'a':
                preg_match_all('#<a\s([^>]*)>(.*?)</a>#s', $html, $m, PREG_SET_ORDER);
                foreach ($m as [, $attrs, $inner]) {
                    if (self::text($inner) === $text && preg_match('/\bhref\s*=\s*"([^"]*)"/i', $attrs, $h)
                        && html_entity_decode($h[1], ENT_QUOTES | ENT_HTML5, 'UTF-8') === $exp[2]) {
                        return true;
                    }
                }
                return false;
            case 'text':
                return str_contains(self::text($html), $text);
            case 'no-em':
                preg_match_all('#<em(?:\s[^>]*)?>(.*?)</em>#s', $html, $m);
                foreach ($m[1] as $inner) {
                    if (str_contains(self::text($inner), $text)) {
                        return false;
                    }
                }
                return true;
        }
        throw new \LogicException("unknown expectation $kind");
    }
}
