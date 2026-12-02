<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title><?= e(isset($title) ? $title . ' · Admin' : 'Admin') ?></title>
    <link rel="stylesheet" href="/css/app.css">
</head>
<body class="admin">
<header class="site-header">
    <a class="brand" href="/admin/posts">Laravel Blog · Admin</a>
    <nav class="site-nav" aria-label="Admin">
        <ul class="nav-links">
            <li><a href="/admin/posts">Posts</a></li>
            <li><a href="/admin/comments">Comments</a></li>
            <li><a href="/">View site</a></li>
        </ul>
    </nav>
</header>
<main class="container">
    <?= component('flash', ['errors' => $errors]) ?>
    <?= $slot ?>
</main>
<script src="/js/app.js" defer></script>
</body>
</html>
