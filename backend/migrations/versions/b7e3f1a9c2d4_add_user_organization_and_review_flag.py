"""Record each account's organization and flag self-registered organizations for review.

Revision ID: b7e3f1a9c2d4
Revises: 9c4a8d2e1f0b

Additive: ``users.organization_id`` is the organization a person joined or added after signing
in. It grants no role; platform administrators grant memberships there. Organizations added by
members start with ``needs_review`` so administrators can spot duplicates or fakes; granting
the first role there clears it.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "b7e3f1a9c2d4"
down_revision = "9c4a8d2e1f0b"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column(
        "users",
        sa.Column(
            "organization_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("organizations.id", name="fk_users_organization_id"),
            nullable=True,
        ),
    )
    op.create_index("ix_users_organization_id", "users", ["organization_id"])
    # Existing members belong to an organization where they already hold a role. Prefer the
    # organization they operate or donate for when they hold roles in several.
    op.execute(
        """
        UPDATE users
        SET organization_id = (
            SELECT m.organization_id
            FROM memberships m
            WHERE m.user_id = users.id
            ORDER BY CASE m.role
                WHEN 'operator' THEN 0 WHEN 'donor' THEN 1 WHEN 'recipient' THEN 2 ELSE 3
            END, m.organization_id
            LIMIT 1
        )
        WHERE EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id)
        """
    )
    op.add_column(
        "organizations",
        sa.Column("needs_review", sa.Boolean(), nullable=False, server_default=sa.text("false")),
    )
    op.add_column(
        "organizations",
        sa.Column(
            "registered_by_user_id",
            postgresql.UUID(as_uuid=True),
            sa.ForeignKey("users.id", name="fk_organizations_registered_by_user_id"),
            nullable=True,
        ),
    )


def downgrade():
    op.drop_column("organizations", "registered_by_user_id")
    op.drop_column("organizations", "needs_review")
    op.drop_index("ix_users_organization_id", table_name="users")
    op.drop_column("users", "organization_id")
