<?php $__extends = 'layouts.app'; ?>
<h1>Latest posts</h1>
<?php if ($posts === []): ?>
    <p class="muted">No posts yet.</p>
<?php endif; ?>
<?php foreach ($posts as $post): ?>
    <article class="post-summary">
        <h2><a href="<?= e($post->url()) ?>"><?= e($post->title) ?></a></h2>
        <p class="muted"><time datetime="<?= e($post->published_at) ?>"><?= e(substr((string) $post->published_at, 0, 10)) ?></time></p>
        <p><?= e(App\Support\Str::limit($post->body, 160)) ?></p>
    </article>
<?php endforeach; ?>
