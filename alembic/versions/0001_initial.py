"""initial schema

Revision ID: 0001_initial
Revises:
Create Date: 2026-04-29 22:00:00
"""

import sqlalchemy as sa

from alembic import op

revision = "0001_initial"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "search_jobs",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("original_query", sa.String(length=300), nullable=False),
        sa.Column("corrected_query", sa.String(length=300), nullable=True),
        sa.Column("canonical_query", sa.String(length=300), nullable=True),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("telegram_user_id", sa.Integer(), nullable=True),
        sa.Column("errors_json", sa.JSON(), nullable=False),
        sa.Column("timings_json", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now()),
    )
    op.create_index("ix_search_jobs_canonical_query", "search_jobs", ["canonical_query"])
    op.create_index("ix_search_jobs_original_query", "search_jobs", ["original_query"])
    op.create_index("ix_search_jobs_status", "search_jobs", ["status"])
    op.create_index("ix_search_jobs_telegram_user_id", "search_jobs", ["telegram_user_id"])

    op.create_table(
        "normalized_queries",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("search_job_id", sa.String(length=36), sa.ForeignKey("search_jobs.id"), nullable=False),
        sa.Column("corrected_query", sa.String(length=300), nullable=False),
        sa.Column("canonical_query", sa.String(length=300), nullable=False),
        sa.Column("tokens_json", sa.JSON(), nullable=False),
        sa.Column("lemmas_json", sa.JSON(), nullable=False),
        sa.Column("synonyms_json", sa.JSON(), nullable=False),
        sa.Column("negative_terms_json", sa.JSON(), nullable=False),
        sa.Column("expected_attributes_json", sa.JSON(), nullable=False),
    )
    op.create_index("ix_normalized_queries_search_job_id", "normalized_queries", ["search_job_id"], unique=True)
    op.create_index("ix_normalized_queries_canonical_query", "normalized_queries", ["canonical_query"])

    op.create_table(
        "offers",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("search_job_id", sa.String(length=36), sa.ForeignKey("search_jobs.id"), nullable=False),
        sa.Column("source", sa.String(length=64), nullable=False),
        sa.Column("title", sa.String(length=500), nullable=False),
        sa.Column("url", sa.Text(), nullable=False),
        sa.Column("current_price", sa.Float(), nullable=True),
        sa.Column("currency", sa.String(length=8), nullable=False),
        sa.Column("image_url", sa.Text(), nullable=True),
        sa.Column("specs_json", sa.JSON(), nullable=False),
        sa.Column("relevance_score", sa.Float(), nullable=False),
        sa.Column("match_reasons_json", sa.JSON(), nullable=False),
        sa.Column("raw_payload_json", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now()),
    )
    op.create_index("ix_offers_search_job_id", "offers", ["search_job_id"])
    op.create_index("ix_offers_source", "offers", ["source"])
    op.create_index("ix_offers_relevance_score", "offers", ["relevance_score"])

    op.create_table(
        "source_runs",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("search_job_id", sa.String(length=36), sa.ForeignKey("search_jobs.id"), nullable=False),
        sa.Column("source", sa.String(length=64), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("offers_found", sa.Integer(), nullable=False),
        sa.Column("min_price", sa.Float(), nullable=True),
        sa.Column("max_price", sa.Float(), nullable=True),
        sa.Column("avg_price", sa.Float(), nullable=True),
        sa.Column("best_price", sa.Float(), nullable=True),
        sa.Column("errors_json", sa.JSON(), nullable=False),
        sa.Column("top_titles_json", sa.JSON(), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), server_default=sa.func.now()),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_source_runs_search_job_id", "source_runs", ["search_job_id"])
    op.create_index("ix_source_runs_source", "source_runs", ["source"])

    op.create_table(
        "http_cache",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("url", sa.Text(), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("status_code", sa.Integer(), nullable=False),
        sa.Column("headers_json", sa.JSON(), nullable=False),
        sa.Column("fetched_at", sa.DateTime(timezone=True), server_default=sa.func.now()),
    )
    op.create_index("ix_http_cache_url", "http_cache", ["url"], unique=True)


def downgrade() -> None:
    op.drop_index("ix_http_cache_url", table_name="http_cache")
    op.drop_table("http_cache")
    op.drop_index("ix_source_runs_source", table_name="source_runs")
    op.drop_index("ix_source_runs_search_job_id", table_name="source_runs")
    op.drop_table("source_runs")
    op.drop_index("ix_offers_relevance_score", table_name="offers")
    op.drop_index("ix_offers_source", table_name="offers")
    op.drop_index("ix_offers_search_job_id", table_name="offers")
    op.drop_table("offers")
    op.drop_index("ix_normalized_queries_canonical_query", table_name="normalized_queries")
    op.drop_index("ix_normalized_queries_search_job_id", table_name="normalized_queries")
    op.drop_table("normalized_queries")
    op.drop_index("ix_search_jobs_telegram_user_id", table_name="search_jobs")
    op.drop_index("ix_search_jobs_status", table_name="search_jobs")
    op.drop_index("ix_search_jobs_original_query", table_name="search_jobs")
    op.drop_index("ix_search_jobs_canonical_query", table_name="search_jobs")
    op.drop_table("search_jobs")
