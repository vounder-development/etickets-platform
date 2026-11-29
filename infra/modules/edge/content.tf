locals {
  files       = fileset(var.web_build_dir, "**")
  html_files  = toset([for file in local.files : file if endswith(file, ".html")])
  asset_files = setsubtract(local.files, local.html_files)
  route_rewrites = {
    for file in local.html_files : "/${trimsuffix(file, "index.html")}" => "/${file}"
    if basename(file) == "index.html" && file != "404/index.html" && !startswith(file, "_")
  }
  content_types = {
    avif  = "image/avif"
    css   = "text/css; charset=utf-8"
    gif   = "image/gif"
    ico   = "image/x-icon"
    jpeg  = "image/jpeg"
    jpg   = "image/jpeg"
    js    = "text/javascript; charset=utf-8"
    json  = "application/json; charset=utf-8"
    mjs   = "text/javascript; charset=utf-8"
    mp3   = "audio/mpeg"
    png   = "image/png"
    svg   = "image/svg+xml"
    txt   = "text/plain; charset=utf-8"
    webp  = "image/webp"
    woff  = "font/woff"
    woff2 = "font/woff2"
    xml   = "application/xml; charset=utf-8"
  }
}

resource "aws_s3_object" "asset" {
  for_each = local.asset_files

  bucket        = aws_s3_bucket.site.id
  key           = each.key
  source        = "${var.web_build_dir}/${each.key}"
  source_hash   = filesha256("${var.web_build_dir}/${each.key}")
  content_type  = lookup(local.content_types, lower(element(reverse(split(".", each.key)), 0)), "application/octet-stream")
  cache_control = startswith(each.key, "_next/static/") ? "public, max-age=31536000, immutable" : "public, max-age=300"

  depends_on = [aws_s3_bucket_server_side_encryption_configuration.site, aws_s3_bucket_versioning.site]
}

resource "aws_s3_object" "html" {
  for_each = local.html_files

  bucket        = aws_s3_bucket.site.id
  key           = each.key
  source        = "${var.web_build_dir}/${each.key}"
  source_hash   = filesha256("${var.web_build_dir}/${each.key}")
  content_type  = "text/html; charset=utf-8"
  cache_control = "no-cache, max-age=0, must-revalidate"

  depends_on = [aws_s3_object.asset]
}
