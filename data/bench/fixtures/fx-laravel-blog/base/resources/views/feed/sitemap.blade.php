<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>/</loc></url>
    <?php foreach ($posts as $post): ?>
        <url><loc><?= e($post->url()) ?></loc><lastmod><?= e(substr((string) ($post->updated_at ?? $post->published_at), 0, 10)) ?></lastmod></url>
    <?php endforeach; ?>
</urlset>
