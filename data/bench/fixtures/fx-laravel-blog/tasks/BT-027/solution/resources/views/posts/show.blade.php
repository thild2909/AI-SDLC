<?php $__extends = 'layouts.app'; $title = $post->title; ?>
<article class="post">
    <h1><?= e($post->title) ?></h1>
    <p class="muted">
        By <?= e($post->author()?->name ?? 'unknown') ?>
        <?php if ($post->published_at !== null): ?>
            on <time datetime="<?= e($post->published_at) ?>"><?= e(substr((string) $post->published_at, 0, 10)) ?></time>
        <?php else: ?>
            (draft)
        <?php endif; ?>
    </p>
    <div class="post-body"><?= e($post->body) ?></div>
    <?php if (!empty($tags)): ?>
        <p class="tags" aria-label="Tags">
            <?php foreach ($tags as $tag): ?>
                <?= component('chip', ['href' => $tag->url(), 'label' => $tag->name]) ?>
            <?php endforeach; ?>
        </p>
    <?php endif; ?>
    <?php if (App\Support\Gate::allows('update', $post)): ?>
        <p class="actions">
            <a class="btn" href="<?= e($post->url() . '/edit') ?>">Edit</a>
            <?php if (App\Support\Gate::allows('delete', $post)): ?>
                <?= component('button', ['action' => $post->url(), 'method' => 'DELETE', 'label' => 'Delete', 'variant' => 'danger']) ?>
            <?php endif; ?>
        </p>
    <?php endif; ?>
</article>

<section id="comments" class="comments">
    <h2>Comments (<?= e(count($comments)) ?>)</h2>
    <?php foreach ($comments as $comment): ?>
        <?= component('comment', ['comment' => $comment]) ?>
    <?php endforeach; ?>

    <form method="POST" action="<?= e($post->url() . '/comments') ?>" class="comment-form">
        <?= csrf_field() ?>
        <h3>Leave a comment</h3>
        <label for="author_name">Name</label>
        <input id="author_name" name="author_name" required maxlength="100" value="<?= e(old('author_name')) ?>">
        <label for="author_email">Email</label>
        <input id="author_email" name="author_email" type="email" required value="<?= e(old('author_email')) ?>">
        <label for="body">Comment</label>
        <textarea id="body" name="body" rows="4" required><?= e(old('body')) ?></textarea>
        <button type="submit" class="btn">Post comment</button>
    </form>
</section>
