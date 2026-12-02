<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title><?= e(isset($title) ? $title . ' · Laravel Blog' : 'Laravel Blog') ?></title>
    <script>
        // Apply the theme before first paint: stored choice ("theme" in localStorage), else the OS preference.
        (function () {
            var dark;
            try {
                var stored = localStorage.getItem('theme');
                dark = stored ? stored === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
            } catch (e) {
                dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
            }
            document.documentElement.classList.toggle('dark', !!dark);
        })();
    </script>
    <link rel="stylesheet" href="/css/app.css">
    <link rel="alternate" type="application/rss+xml" title="Laravel Blog" href="/feed">
</head>
<body>
<header class="site-header">
    <a class="brand" href="/">Laravel Blog</a>
    <button type="button" class="nav-toggle" aria-expanded="false" aria-controls="site-menu" aria-label="Open menu">
        <span aria-hidden="true">&#9776;</span>
    </button>
    <nav class="site-nav" aria-label="Main">
        <ul class="nav-links" id="site-menu">
            <li><a href="/">Home</a></li>
            <li><a href="/feed">RSS feed</a></li>
            <li><a href="/sitemap.xml">Sitemap</a></li>
            <?php if ($currentUser?->canWrite()): ?>
                <li><a href="/posts/create">New post</a></li>
            <?php endif; ?>
            <?php if ($currentUser?->isEditor()): ?>
                <li><a href="/admin/posts">Admin</a></li>
            <?php endif; ?>
        </ul>
    </nav>
    <button type="button" class="theme-toggle" aria-pressed="false" aria-label="Toggle dark theme">
        <span aria-hidden="true">&#9680;</span>
    </button>
</header>
<main class="container">
    <?= component('flash', ['errors' => $errors]) ?>
    <?= $slot ?>
</main>
<footer class="site-footer">
    <p>&copy; Laravel Blog · <a href="/feed">RSS</a></p>
</footer>
<script src="/js/app.js" defer></script>
</body>
</html>
