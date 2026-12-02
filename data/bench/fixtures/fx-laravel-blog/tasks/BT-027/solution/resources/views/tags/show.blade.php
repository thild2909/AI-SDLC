<?php $__extends = 'layouts.app'; $title = 'Tagged ' . $tag->name; ?>
<h1>Posts tagged “<?= e($tag->name) ?>”</h1>
<?php if (count($posts) === 0): ?>
    <p class="muted">No published posts with this tag yet.</p>
<?php endif; ?>
<?php foreach ($posts as $post): ?>
    <article class="post-summary">
        <h2><a href="<?= e($post->url()) ?>"><?= e($post->title) ?></a></h2>
        <p class="muted"><time datetime="<?= e($post->published_at) ?>"><?= e(substr((string) $post->published_at, 0, 10)) ?></time></p>
    </article>
<?php endforeach; ?>
<?= component('pagination', ['paginator' => $posts]) ?>
