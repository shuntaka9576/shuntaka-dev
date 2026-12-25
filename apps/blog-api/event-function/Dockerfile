# syntax=docker/dockerfile:1

# blog-api の Event Function のイメージ。Rust はここではビルドしない。
# CDK (iac/aws/lib/web-function-package.ts) が cargo zigbuild で作った aarch64 musl の
# server (Web Function と同じバイナリ) をこのファイルの隣に置いてから docker build する。

# ---- Lambda Web Adapter (extension) ----
FROM public.ecr.aws/awsguru/aws-lambda-adapter:0.9.0 AS aws-lambda-adapter

# ---- Runtime ----
FROM gcr.io/distroless/cc-debian13:nonroot
COPY --from=aws-lambda-adapter /lambda-adapter /opt/extensions/lambda-adapter
WORKDIR /app
COPY --chown=nonroot:nonroot server /app/server
USER nonroot
EXPOSE 8080
CMD ["/app/server"]
