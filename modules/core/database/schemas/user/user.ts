import axios from "axios";
import lifeCyclePlugin from "@coreModule/database/plugins/lifeCyclePlugin";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import {Response} from "express";
import speakeasy from 'speakeasy';
import {randomUUID} from "node:crypto";
import {normalizeSchemaPermissions} from "@coreModule/database/utilities";
import {IRole} from "@coreModule/database/schemas/role/role";
import {IMedia} from "@coreModule/database/schemas/media/media";
import {ClientSession, ObjectId} from "mongodb";
import {getLogger, serverLogger} from "@coreModule/loggers/serverLog";
import {ActionException} from "armonia/src/modules/core/types";
import {ICompany} from "@coreModule/database/schemas/company/company";
import {IUserSession} from "@coreModule/database/schemas/userSession/userSession";
import {applyUserIndexes} from "./user.indexes";
import {validateSchemaDefAgainstMongoose} from "@coreModule/database/utilities/validateSchemaDefAgainstMongoose";
import {UserSchemaDef} from "armonia/src/modules/core/api/company/private/users/user.schema-def";
import {SUPPORTED_LOCALES, type SupportedLocale} from "armonia/src/modules/core/constants";
import {Document, model, Schema, SchemaTypes} from "mongoose";
import {isKafkaConnected} from "@coreModule/connections/connectToKafka";
import {apiValidationException} from "armonia/src/modules/core/helpers/exceptions";
import {AUTHENTICATION, CONSTANTS, IP_INFO} from "@coreModule/environment";
import {generateRandomString} from "@coreModule/utilities/helpers";
import {
    AddToLoginHistory,
    SendActivationEmail,
    SendForgotPasswordEmail,
    SendInvitationEmail,
    SendMfaDisableEmail,
    sendAccountEmailAfterCommit,
} from "@coreModule/utilities/database/user";
import {
    ActivationEmailEvent,
    ForgotPasswordEmailEvent,
    InvitationEmailEvent,
    LoginHistoryEvent,
    MFADisableEmailEvent
} from "@coreModule/kafka/types";
import {
    publishActivationEmailEvent,
    publishForgotPasswordEmailEvent,
    publishInvitationEmailEvent,
    publishLoginHistoryEvent,
    publishMfaDisableEmailEvent
} from "@coreModule/kafka/kafkaProducer";
import auditPlugin from "@coreModule/database/plugins/auditPlugin";
import {COLUMN_TYPE} from "armonia/src/modules/core/database/filter/typeOperators";
import {ILifeCyclePluginFields} from "@coreModule/database/types/plugin-fields";
import {addModelData} from "@coreModule/database/collections";
import {SimpleBlankUserSnippet} from "@coreModule/database/schemas/user/user.snippets";
import {RoleSimpleSnippet} from "@coreModule/database/schemas/role/role.snippets";
import {getRolesAccess} from "@coreModule/utilities/security/roleAccessCache";
import {getCompanyModules} from "@coreModule/utilities/modules/companyModules";
import {platformTagPrefixes} from "@coreModule/utilities/security/platformListRegistry";
import {withTenant} from "@coreModule/utilities/endpoints/tenantScope";
import {checkTenantReferences} from "@coreModule/database/plugins/tenantReferences";

let userService: any;
let roleService: any;
let companyService: any;
let userSessionService: any;

const getServices = async () => {
    if (!userService) {
        const [
            {userService: u},
            {roleService: r},
            {companyService: c},
            {userSessionService: us},
        ] = await Promise.all([
            import("@coreModule/database/schemas/user/user.service"),
            import("@coreModule/database/schemas/role/role.service"),
            import("@coreModule/database/schemas/company/company.service"),
            import("@coreModule/database/schemas/userSession/userSession.service"),
        ]);
        userService = u;
        roleService = r;
        companyService = c;
        userSessionService = us;
    }
    return {userService, roleService, companyService, userSessionService};
};

const findCompanyRole = (roles: IEmbeddedCompanyRole[], companyId: ObjectId): IEmbeddedCompanyRole | undefined => {
    return roles.find((role: IEmbeddedCompanyRole) => {
        const roleCompanyId = role.company?._id || role.company;
        return roleCompanyId?.toString() === companyId.toString();
    });
}

export interface IEmbeddedCompanyRole {

    active: "active" | "inactive" | "invited";
    unsuccessfulLogins: number;
    lockedOutUntil: Date | null;
    lastLogin: Date | null;
    rolesCount: number;
    /** Stored as ids; populated to IRole only where a query asks for it. */
    roles: (IRole | ObjectId)[];
    /** Stored as an id; populated to ICompany only where a query asks for it. */
    company: ICompany | ObjectId;
    /** Notification codes this member turned off in this company (D117); none means every type is on. */
    mutedNotifications?: string[];
    _id: ObjectId;
}

export interface IUser extends Document, ILifeCyclePluginFields {

    _id: ObjectId,
    username: string,
    password: string,
    registerDate: Date,
    registeredFrom?: IUser,
    mfaStatus: "active" | "notActive",
    mfaSecret: string,
    online: boolean,
    isBot: boolean,
    isVisitor: boolean,
    /** Set when the platform bans the account (D191): it can no longer sign in anywhere. */
    bannedAt?: Date,
    bannedReason?: string,
    bannedBy?: ObjectId,
    requests: {
        mfaActivation: {
            secret: string
        },
        mfaDeactivation: {
            code: string,
            attempts: number,
            date?: Date,
            lockedUntil?: Date
        },
        passwordReset: {
            opened: boolean,
            code: string,
            attempts: number,
            date?: Date,
            lockedUntil?: Date
        },
        activation: {
            code: string,
            email: string,
            attempts: number,
            date?: Date,
            lockedUntil?: Date
        },
        telegram: {
            code: string
        },
        invitation: {
            opened: boolean,
            code: string,
            attempts: number,
            date?: Date,
            lockedUntil?: Date,
            invitedBy: IUser,
            invitedAt: Date,
            invitationExpiresAt: Date,
            accepted: boolean,
            acceptedAt?: Date,
            welcomeMessage: string,
            company: ICompany
        }
    },

    name: string;
    surname: string;
    fullName: string;
    timezone: string;
    /** The language server-rendered notices (SMS, WhatsApp, Telegram) are written in (D128); unset until picked. */
    preferredLanguage?: SupportedLocale;
    /** The country the person lives in, kept from the first form that asked (D211); forms fill it in from here. */
    country?: ObjectId;
    birthday: Date;
    phoneNumber: string;
    companies: ICompany[];
    roles: IEmbeddedCompanyRole[];
    telegramNotify?: boolean;
    telegram: {
        runProtocols: boolean,
        chatId?: number
    };
    photo?: IMedia,
    cover?: IMedia,
    isEmailVerified: boolean,
    emailVerifiedAt?: Date,

    // Methods
    addLoginHistory: (companyId: ObjectId, request: any, error: ActionException | null, session?: ClientSession) => Promise<void>,
    /** `next`: the site's path to open after the first sign-in, carried on the activation link (P23.12). */
    sendActivationEmail: (emailAddress: string, languageCode: string, session?: ClientSession, logger?: serverLogger, origin?: string, next?: string) => Promise<void>,
    isMfaEnabled: () => boolean,
    verifyMfa: (companyId: ObjectId, mfaCode: string, languageCode?: string) => Promise<void>,
    verifyRequestMfa: (mfaCode: string) => boolean,
    createOrUpdateSession: (
        companyId: ObjectId,
        deviceId: string,
        userAgent: string,
        ipAddress: string,
        response: Response,
        languageCode: string,
        host?: string,
    ) => Promise<{ session: IUserSession; isNewDevice: boolean }>,
    generateJWTToken: (companyId: ObjectId, audience: "client" | "panel", userSessionId: string, languageCode?: string) => Promise<{token: string, refreshToken: string}>,
    sendDisableMfaEmail: (languageCode: string, session?: ClientSession, logger?: serverLogger) => Promise<void>,
    sendForgotPasswordEmail: (languageCode: string, session?: ClientSession, logger?: serverLogger, origin?: string) => Promise<void>,
    sendInvitationEmail: (welcomeMessage: string, companyName: string, inviterName: string, languageCode: string, companyId: ObjectId, session?: ClientSession, logger?: serverLogger) => Promise<void>,
    checkPassword: (companyId: ObjectId, candidatePassword: string, languageCode: string) => Promise<void>,
    checkAccountAccessibility: (companyId: ObjectId, languageCode: string, session?: ClientSession, logger?: serverLogger) => Promise<void>,
    updateUnsuccessfulLogins: (companyId: ObjectId, session?: ClientSession) => Promise<void>,
    resetUnsuccessfulLogins: (companyId: ObjectId, session?: ClientSession) => Promise<void>,
    getUnsuccessfulLogins: (companyId: ObjectId) => Promise<number>,
    isUserActive: (companyId: ObjectId) => Promise<boolean>,
    changeAccountStatus: (companyId: ObjectId, status: boolean, session?: ClientSession) => Promise<void>,
    /** `modules` = the company's effective modules when the caller already has them; looked up otherwise. */
    getCompanyAccess: (companyId: ObjectId, modules?: readonly string[], extraTagPrefixes?: readonly string[]) => Promise<{isAdmin: boolean, permissions: string[]}>;

    getCompanyRolePermissions: (companyId: ObjectId) => Promise<string[]>;
    companyRoleHasPermission: (companyId: ObjectId, permission: string) => Promise<boolean>;
    hasAtLeastOneRole: (companyId: ObjectId) => Promise<boolean>;
    getUserRoles: (companyId: ObjectId) => Promise<IRole[]>;
    getCompanies: () => Promise<{_id: ObjectId, name: string}[]>;
    getCompanyIds: () => Promise<ObjectId[]>;
    isAdmin: (companyId: ObjectId) => Promise<boolean>;

}

const UserSchema = new Schema<IUser>(
    {
        //profile info
        name: {
            type: SchemaTypes.String,
            required: true,
            trim: true,
            permissions: {
                self: {
                    publicRead: true,
                    publicWrite: true,
                },
            },
        },
        surname: {
            type: SchemaTypes.String,
            required: true,
            permissions: {
                self: {
                    publicRead: true,
                    publicWrite: true,
                },
            },
        },
        // After the name, so the users table leads with the person (TD-F124).
        username: {
            type: SchemaTypes.String,
            required: true,
            unique: true,
            permissions: {
                self: {
                    publicRead: true,
                    publicWrite: true,
                },
            },
        },
        fullName: {
            type: SchemaTypes.String,
            required: true,
            permissions: {
                self: {
                    read: "no-permission",
                    write: "no-permission"
                },
                others: {
                    read: "no-permission",
                    write: "no-permission"
                }
            }
        },
        timezone: {
            type: SchemaTypes.String,
            required: true,
            default: "Europe/Berlin",
        },
        // Set from the panel's language choice; only the user changes it (D128).
        preferredLanguage: {
            type: SchemaTypes.String,
            enum: SUPPORTED_LOCALES,
            permissions: {
                self: {
                    publicRead: true,
                    publicWrite: true,
                },
                others: {
                    write: "no-permission"
                }
            },
        },
        // A platform country (D211): set the first time a form asks where the person lives; the person may change it.
        country: {
            type: SchemaTypes.ObjectId,
            ref: "Country",
            permissions: {
                self: {
                    publicRead: true,
                    publicWrite: true,
                },
                others: {
                    write: "no-permission"
                }
            },
            dynamicTableConfiguration: {hideColumn: true, filterable: false},
        },
        birthday: {
            type: SchemaTypes.Date,
            dynamicTableConfiguration: {
                cellType: COLUMN_TYPE.DATE
            }
        },
        phoneNumber: {
            type: SchemaTypes.String,
            permissions: {
                self: {
                    publicRead: true,
                    publicWrite: true,
                },
            },
        },
        telegram: {
            type: {
                runProtocols: {
                    type: Boolean,
                    permissions: {
                        self: {
                            read: "no-permission",
                            write: "no-permission",
                        },
                        others: {
                            read: "no-permission",
                            write: "no-permission",
                        },
                    },
                },
                chatId: {
                    type: Number,
                    permissions: {
                        self: {
                            read: "no-permission",
                            write: "no-permission",
                        },
                        others: {
                            read: "no-permission",
                            write: "no-permission",
                        },
                    },
                },
            }
        },
        photo: {
            type: SchemaTypes.ObjectId,
            ref: "Media",
            dynamicTableConfiguration: {
                filterable: false,
                sortable: false,
                cellType: COLUMN_TYPE.AVATAR
            }
        },
        cover: {
            type: SchemaTypes.ObjectId,
            ref: "Media",
            dynamicTableConfiguration: {
                filterable: false,
                sortable: false,
                cellType: COLUMN_TYPE.AVATAR
            }
        },
        isEmailVerified: {
            type: SchemaTypes.Boolean,
            permissions: {
                self: {
                    publicRead: true,
                    write: "no-permission"
                },
                others: {}
            },
            dynamicTableConfiguration: {
                dtoPath: "verified"
            }
        },
        emailVerifiedAt: {
            type: SchemaTypes.Date,
            permissions: {
                self: {
                    write: "no-permission"
                },
                others: {
                    write: "no-permission"
                }
            },
        },
        registeredFrom: {
            type: SchemaTypes.ObjectId,
            ref: "User",
            refAllowlist: SimpleBlankUserSnippet,
            permissions: {
                self: {
                    write: "no-permission"
                },
                others: {
                    write: "no-permission"
                }
            },
            dynamicTableConfiguration: {
                refDisplayKey: ["name", "surname"]
            }
        },
        registerDate: {
            type: SchemaTypes.Date,
            default: Date.now(),
            permissions: {
                self: {
                    write: "no-permission"
                },
                others: {
                    write: "no-permission"
                }
            }
        },
        online: {
            type: SchemaTypes.Boolean,
            default: false,
            permissions: {
                self: {
                    write: "no-permission"
                },
                others: {
                    write: "no-permission"
                }
            }
        },
        isBot: {
            type: SchemaTypes.Boolean,
            default: false,
            permissions: {
                self: {
                    write: "no-permission"
                },
                others: {
                    write: "no-permission"
                }
            },
            // Lists leave bots out already, so neither a column nor a filter says anything (TD-F121).
            dynamicTableConfiguration: {
                visible: false,
                filterable: false
            }
        },
        // Written only by the platform's report desk (D191); read by sign-in and authMW, never sent to a client.
        bannedAt: {
            type: SchemaTypes.Date,
            permissions: {
                self: {read: "no-permission", write: "no-permission"},
                others: {read: "no-permission", write: "no-permission"},
            },
        },
        bannedReason: {
            type: SchemaTypes.String,
            permissions: {
                self: {read: "no-permission", write: "no-permission"},
                others: {read: "no-permission", write: "no-permission"},
            },
        },
        bannedBy: {
            type: SchemaTypes.ObjectId,
            permissions: {
                self: {read: "no-permission", write: "no-permission"},
                others: {read: "no-permission", write: "no-permission"},
            },
        },
        isVisitor: {
            type: SchemaTypes.Boolean,
            default: false,
            permissions: {
                self: {
                    read: "no-permission",
                    write: "no-permission"
                },
                others: {
                    read: "no-permission",
                    write: "no-permission"
                }
            }
        },
        companies: {
            type: [SchemaTypes.ObjectId],
            ref: "Company",
            default: [],
            permissions: {
                self: {
                    read: "no-permission",
                    write: "no-permission"
                },
                others: {
                    read: "no-permission",
                    write: "no-permission"
                }
            }
        },
        roles: [{
            type: {
                active: {
                    type: SchemaTypes.String,
                    enum: ["active", "inactive", "invited"],
                    default: "active",
                    dynamicTableConfiguration: {
                        enumTones: {
                            active:     "success",
                            inactive:   "neutral",
                            invited:    "info",
                        },
                        dtoPath: "status"
                    }
                },
                unsuccessfulLogins: {
                    type: SchemaTypes.Number,
                    required: true,
                    default: 0,
                    permissions: {
                        self: {
                            write: "no-permission"
                        },
                        others: {}
                    },
                    dynamicTableConfiguration: {
                        visible: false,
                        filterable: false,
                        dtoPath: "unsuccessfulLogins"
                    }
                },
                lockedOutUntil: {
                    type: SchemaTypes.Date,
                    permissions: {
                        self: {
                            write: "no-permission"
                        },
                        others: {}
                    },
                    dynamicTableConfiguration: {
                        visible: false,
                        filterable: false,
                        dtoPath: "lockedOutUntil"
                    }
                },
                lastLogin: {
                    type: SchemaTypes.Date,
                    required: false,
                    permissions: {
                        self: {
                            write: "no-permission"
                        },
                        others: {
                            write: "no-permission"
                        }
                    },
                    dynamicTableConfiguration: {
                        dtoPath: "lastLogin"
                    }
                },
                rolesCount: {
                    type: SchemaTypes.Number,
                    required: true,
                    permissions: {
                        self: {
                            read: "no-permission",
                            write: "no-permission"
                        },
                        others: {
                            read: "no-permission",
                            write: "no-permission"
                        }
                    }
                },
                roles: {
                    type: [SchemaTypes.ObjectId],
                    ref: "Role",
                    refAllowlist: RoleSimpleSnippet,
                    permissions: {
                        self: {
                            write: "no-permission"
                        },
                        others: {}
                    },
                    dynamicTableConfiguration: {
                        dtoPath: "roles",
                        refDisplayKey: ["name"],
                    }
                },
                company: {
                    type: SchemaTypes.ObjectId,
                    ref: "Company",
                    permissions: {
                        self: {
                            read: "no-permission",
                            write: "no-permission"
                        },
                        others: {
                            read: "no-permission",
                            write: "no-permission"
                        }
                    }
                },
                // Read and written only through the notification preferences endpoints (D117).
                mutedNotifications: {
                    type: [SchemaTypes.String],
                    default: undefined,
                    permissions: {
                        self: {
                            read: "no-permission",
                            write: "no-permission"
                        },
                        others: {
                            read: "no-permission",
                            write: "no-permission"
                        }
                    }
                },
            },
            default: []
        }],

        // security
        password: {
            type: SchemaTypes.String,
            required: true,
            permissions: {
                self: {
                    read: "no-permission",
                    publicWrite: true,
                },
                others: {
                    read: "no-permission",
                }
            }
        },
        mfaStatus: {
            type: SchemaTypes.String,
            enum: ["active", "notActive"],
            default: "notActive",
            permissions: {
                self: {
                    publicRead: true,
                    publicWrite: true,
                },
            },
            dynamicTableConfiguration: {
                enumTones: {
                    active:      "success",
                    notActive:   "neutral",
                },
            },
        },
        mfaSecret: {
            type: SchemaTypes.String,
            required: false,
            permissions: {
                self: {
                    read: "no-permission",
                    publicWrite: true,
                },
                others: {
                    read: "no-permission",
                    write: "no-permission"
                }
            }
        },
        requests: {
            type: {
                mfaActivation: {
                    type: {
                        secret: {
                            type: SchemaTypes.String,
                            permissions: {
                                self: {
                                    read: "no-permission",
                                    write: "no-permission"
                                },
                                others: {
                                    read: "no-permission",
                                    write: "no-permission"
                                }
                            }
                        }
                    },
                    permissions: {
                        self: {
                            read: "no-permission",
                            write: "no-permission"
                        },
                        others: {
                            read: "no-permission",
                            write: "no-permission"
                        }
                    }
                },
                mfaDeactivation: {
                    type: {
                        code: {
                            type: SchemaTypes.String,
                            permissions: {
                                self: {
                                    read: "no-permission",
                                    write: "no-permission"
                                },
                                others: {
                                    read: "no-permission",
                                    write: "no-permission"
                                }
                            }
                        },
                        attempts: {
                            type: SchemaTypes.Number,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {
                                    write: "no-permission"
                                }
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        date: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {
                                    write: "no-permission"
                                }
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        lockedUntil: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        }
                    }
                },
                passwordReset: {
                    type: {
                        opened: {
                            type: SchemaTypes.Boolean,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {
                                    write: "no-permission"
                                }
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        code: {
                            type: SchemaTypes.String,
                            permissions: {
                                self: {
                                    read: "no-permission",
                                    write: "no-permission"
                                },
                                others: {
                                    read: "no-permission",
                                    write: "no-permission"
                                }
                            }
                        },
                        attempts: {
                            type: SchemaTypes.Number,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {
                                    write: "no-permission"
                                }
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        date: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {
                                    write: "no-permission"
                                }
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        lockedUntil: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        }
                    }
                },
                activation: {
                    type: {
                        code: {
                            type: SchemaTypes.String,
                            permissions: {
                                self: {
                                    read: "no-permission",
                                    write: "no-permission"
                                },
                                others: {
                                    read: "no-permission",
                                    write: "no-permission"
                                }
                            }
                        },
                        email: {
                            type: SchemaTypes.String,
                            permissions: {
                                self: {
                                    // read: "no-permission",
                                    write: "no-permission"
                                },
                                others: {
                                    // read: "no-permission",
                                    write: "no-permission"
                                }
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        attempts: {
                            type: SchemaTypes.Number,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {
                                    write: "no-permission"
                                }
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        date: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        lockedUntil: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        }
                    }
                },
                invitation: {
                    type: {
                        opened: {
                            type: SchemaTypes.Boolean,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        code: {
                            type: SchemaTypes.String,
                            permissions: {
                                self: {
                                    read: "no-permission",
                                    write: "no-permission"
                                },
                                others: {
                                    read: "no-permission",
                                    write: "no-permission"
                                }
                            }
                        },
                        attempts: {
                            type: SchemaTypes.Number,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        date: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        lockedUntil: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        invitedBy: {
                            type: SchemaTypes.ObjectId,
                            ref: "User",
                            refAllowlist: SimpleBlankUserSnippet,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false,
                                refDisplayKey: ["name", "surname"]
                            }
                        },
                        invitedAt: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        invitationExpiresAt: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {
                                }
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        accepted: {
                            type: SchemaTypes.Boolean,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        acceptedAt: {
                            type: SchemaTypes.Date,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {}
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        welcomeMessage: {
                            type: SchemaTypes.String,
                            permissions: {
                                self: {
                                    write: "no-permission"
                                },
                                others: {
                                    write: "no-permission"
                                }
                            },
                            dynamicTableConfiguration: {
                                visible: false,
                                filterable: false
                            }
                        },
                        company: {
                            type: SchemaTypes.ObjectId,
                            ref: "Company",
                            permissions: {
                                self: {
                                    read: "no-permission",
                                    write: "no-permission"
                                },
                                others: {
                                    read: "no-permission",
                                    write: "no-permission"
                                }
                            },
                        }
                    }
                },
                telegram: {
                    type: {
                        code: {
                            type: SchemaTypes.String,
                            permissions: {
                                self: {
                                    read: "no-permission",
                                    write: "no-permission"
                                },
                                others: {
                                    read: "no-permission",
                                    write: "no-permission"
                                }
                            }
                        }
                    }
                }
            }
        },
    },
    {
        // No softDeletePlugin: users are not deleted/restored. Hide/disable is company-role status.
        permissions: {
            self: {
                delete: "no-permission",
                restore: "no-permission",
            },
            others: {
                delete: "no-permission",
                restore: "no-permission",
            }
        }
    }
);

UserSchema.pre("save", async function (next){
    let user: any = this;

    if( user.isModified("name") || user.isModified("surname") ){
        user.fullName = user.name + " " + user.surname;
    }

    if( !user.isModified( "password" ) ){
        //TODO possible hash attack on reset or password forget
        return next();
    }
    try {
        const salt = await bcrypt.genSalt(AUTHENTICATION.SALT);
        user.password = await bcrypt.hash(user.password, salt);
        next();
    } catch (err) {
        next(err);
    }
});

UserSchema.methods.addLoginHistory = async function (companyId: ObjectId, req: any, error: ActionException | null, session?: ClientSession): Promise<void> {

    let loginEvent: LoginHistoryEvent = {
        eventType: "login_history",
        userId: this._id.toString(),
        companyId: companyId.toString(),
        userAgent: req.body?.userAgent ?? req.headers?.['user-agent'] ?? "Unknown",
        requestIP: req.body?.requestIp ?? req.ip ?? "",
        userMfaEnabled: this.isMfaEnabled(),
        timestamp: Date.now(),
        error: error
    }

    if( isKafkaConnected() ){
        // Not awaited, so a slow broker never delays the login; stored directly when the publish fails.
        publishLoginHistoryEvent(loginEvent)
            .then(async (published) => { if (!published) await AddToLoginHistory(loginEvent); })
            .catch((err) => getLogger("login_history").warn(`Failed to persist login history: ${err instanceof Error ? err.message : String(err)}`));
    }
    else{
        try{
            await AddToLoginHistory(loginEvent, session);
        }catch (e){
            getLogger("login_history").warn(
                `Failed to persist login history: ${e instanceof Error ? e.message : String(e)}`,
            );
        }
    }
}

UserSchema.methods.sendActivationEmail = async function (emailAddress: string, languageCode: string = CONSTANTS.DEFAULT_LANGUAGE, session?: ClientSession, logger?: serverLogger, origin?: string, next?: string): Promise<void> {

    const now = new Date();

    // Initialize activation fields if they don't exist
    const activationCode = generateRandomString(64);
    let updateUserActivationRequest = {
        "isEmailVerified": false,
        "requests.activation.code": activationCode,
        "requests.activation.email": emailAddress
    }

    let unsetLockedOut = false;
    if( !!this.requests?.activation?.lockedUntil && new Date(this.requests.activation.lockedUntil).getTime() > now.getTime() ){
        throw apiValidationException(
            "activation_link_sent_too_many_times",
            null,
            null,
            languageCode,
            [
                this.requests.activation.lockedUntil.toLocaleString(languageCode, {
                    day: '2-digit',
                    month: 'long',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false,
                    timeZone: this.timezone
                })
            ]
        );
    }
    else {
        if( !!this.requests?.activation?.lockedUntil ){
            unsetLockedOut = true;
            updateUserActivationRequest["requests.activation.attempts"] = 1;
        }
        else{
            if (!!this.requests?.activation?.attempts && AUTHENTICATION.ACTIVATION_EMAIL_TIMEOUT && this.requests.activation.attempts >= (AUTHENTICATION.ACTIVATION_EMAIL_MAX_ATTEMPTS - 1)) {
                updateUserActivationRequest["requests.activation.lockedUntil"] = new Date(now.getTime() + AUTHENTICATION.ACTIVATION_EMAIL_LOCKOUT_DURATION);
                updateUserActivationRequest["requests.activation.attempts"] = (this.requests.activation.attempts ?? 0) + 1;
            }
            else{
                updateUserActivationRequest["requests.activation.attempts"] = (this.requests?.activation?.attempts ?? 0) + 1;
            }
        }
    }

    const activationCompanyId =
        this.roles?.[0]?.company?._id?.toString() ??
        this.roles?.[0]?.company?.toString();

    const activationEmail: ActivationEmailEvent = {
        eventType: "activation_email",
        email: emailAddress,
        userId: this._id.toString(),
        fullName: this.name + " " + this.surname,
        activationCode: activationCode,
        languageCode: languageCode,
        timestamp: Date.now(),
        companyId: activationCompanyId,
        ...(origin ? {origin} : {}),
        ...(next ? {next} : {}),
    }

    await sendAccountEmailAfterCommit(session, logger, "activation", () => publishActivationEmailEvent(activationEmail), () => SendActivationEmail(activationEmail));

    const { userService } = await getServices();
    // Use auditUserId from $locals if set (for public endpoints, this will be the user's own ID for self-action)
    // Otherwise, use the user's own ID as fallback for self-service actions
    const auditUserId = this.$locals?.auditUserId || this._id;
    await userService.updateByIdOrThrow(
        this._id,
        {
            $set: updateUserActivationRequest,
            $unset: {
                ...(
                    unsetLockedOut ? {
                        "requests.activation.lockedUntil": "",
                    } : {}
                )
            }
        },
        { session, logger, languageCode, auditUserId: auditUserId.toString() }
    );

}

UserSchema.methods.isMfaEnabled = function (){
    return this.mfaStatus === "active";
}

UserSchema.methods.verifyMfa = async function (companyId: ObjectId, mfaCode: string, languageCode: string = CONSTANTS.DEFAULT_LANGUAGE): Promise<void> {
    if( !this.isMfaEnabled() ){
        throw apiValidationException("mfa_not_enabled", null, null, languageCode);
    }
    const isValid = speakeasy.totp.verify({
        secret: this.mfaSecret, // The user's stored secret
        token: mfaCode,         // The OTP entered by the user
        window: 1,              // Validate against previous and next OTPs to account for clock drift
    });
    if (!isValid) {
        countFailedSignIn(this, companyId);
        throw apiValidationException("mfa_code_invalid", null, null, languageCode);
    }
}

UserSchema.methods.verifyRequestMfa = function (mfaCode: string): boolean {
    return speakeasy.totp.verify({
        secret: this.requests.mfaActivation.secret, // The user's stored secret
        token: mfaCode,                             // The OTP entered by the user
        window: 1,                                  // Validate against previous and next OTPs to account for clock drift
    });
}

UserSchema.methods.createOrUpdateSession = async function (companyId: ObjectId, deviceId: string, userAgent: string, ipAddress: string, response: Response, languageCode: string = CONSTANTS.DEFAULT_LANGUAGE, host?: string): Promise<{ session: IUserSession; isNewDevice: boolean }> {

    const { userSessionService } = await getServices();

    const normalizedDeviceId = (typeof deviceId === "string" ? deviceId.trim() : "") || "";

    const now = new Date();
    let userSession = await userSessionService.findOne({
        user: this._id,
        deviceId: normalizedDeviceId,
        company: companyId,
        isActive: true,
    });
    const expiresAt = new Date(now.getTime() + AUTHENTICATION.SESSION_EXPIRES_IN);
    let sessionId: string;
    let isNewDevice = false;

    let geolocation: any = null;
    try {
        if( IP_INFO.ENABLED ){
            const response = await axios.get(`https://ipinfo.io/${ipAddress}/json?token=${IP_INFO.TOKEN}`);
            geolocation = {
                ...response.data,
                time: now
            };
        }
    } catch (error) {
        getLogger("user_session").debug(
            `IP geolocation lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
    }

    if( userSession ){
        // Update existing session
        userSession.lastActiveAt = now;
        userSession.expiresAt = expiresAt;
        if (host) userSession.host = host;
        userSession.ipAddress = ipAddress;
        if( userSession.geolocation && geolocation ){
            userSession.geolocation.push(geolocation);
        }
        await userSession.save();
        sessionId = userSession.sessionId;
    }
    else{
        // "New device" for security alerts = this deviceId has never been stored for (user, company),
        // not merely "we opened a new session row" (e.g. after revoke/inactive).
        const anyPriorSameDevice = await userSessionService.findOne({
            user: this._id,
            deviceId: normalizedDeviceId,
            company: companyId,
        });
        isNewDevice = !anyPriorSameDevice;

        sessionId = randomUUID();
        userSession = await userSessionService.create({
            user: this._id,
            company: companyId,
            sessionId,
            deviceId: normalizedDeviceId,
            userAgent,
            ipAddress,
            geolocation: !!geolocation ? [geolocation]: [],
            createdAt: now,
            lastActiveAt: now,
            expiresAt,
            isActive: true,
            ...(host ? {host} : {}),
        });
    }

    if (response) {
        response.cookie("sessionId", sessionId, {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production",
            sameSite: "lax",
            maxAge: AUTHENTICATION.SESSION_EXPIRES_IN,
        });
    }

    return { session: userSession, isNewDevice };

}

UserSchema.methods.generateJWTToken = async function (companyId: ObjectId, audience: "client" | "panel", userSessionId: string, languageCode: string = CONSTANTS.DEFAULT_LANGUAGE): Promise<{token: string, refreshToken: string}> {
    try{

        const { companyService } = await getServices();
        const company = await companyService.findByIdOrThrow(companyId, {languageCode}, "", "_id name");

        const token = jwt.sign(
            {
                id: this._id.toString(),
                sessionId: userSessionId,
                company: {
                    _id: company._id.toString(),
                    name: company.name
                },
                username: this.username
            },
            AUTHENTICATION.JWT_SECRET,
            {
                issuer: AUTHENTICATION.JWT_ISSUER,
                audience: audience === "client" ? AUTHENTICATION.JWT_CLIENT_AUDIENCE : AUTHENTICATION.JWT_PANEL_AUDIENCE,
                expiresIn: AUTHENTICATION.JWT_EXPIRES_IN
            }
        );

        // Generate refresh token (long-lived, minimal payload for security)
        const refreshToken = jwt.sign(
            {
                id: this._id.toString(),
                sessionId: userSessionId,
                companyId: companyId.toString(),
                type: "refresh"
            },
            AUTHENTICATION.JWT_SECRET,
            {
                issuer: AUTHENTICATION.JWT_ISSUER,
                audience: audience === "client" ? AUTHENTICATION.JWT_CLIENT_AUDIENCE : AUTHENTICATION.JWT_PANEL_AUDIENCE,
                expiresIn: AUTHENTICATION.JWT_REFRESH_TOKEN_EXPIRES_IN
            }
        );

        return {
            token,
            refreshToken
        };
    }
    catch(e: any){
        throw apiValidationException("could_not_sign_JWT", null, null, languageCode);
    }
}

UserSchema.methods.sendDisableMfaEmail = async function (languageCode: string = CONSTANTS.DEFAULT_LANGUAGE, session?: ClientSession, logger?: serverLogger){

    // Check if MFA is enabled
    if (!this.isMfaEnabled()) {
        throw apiValidationException("mfa_not_enabled_to_receive_deactivation_code", null, null, languageCode);
    }

    const now = new Date();

    const deactivationCode = generateRandomString(64);
    let updateMfaDeactivationRequest = {
        "requests.mfaDeactivation.code": deactivationCode
    }

    let unsetLockedOut = false;
    if( !!this.requests?.mfaDeactivation?.lockedUntil && new Date(this.requests.mfaDeactivation.lockedUntil).getTime() > now.getTime() ){
        throw apiValidationException(
            "mfa_deactivation_link_sent_too_many_times",
            null,
            null,
            languageCode,
            [
                this.requests.mfaDeactivation.lockedUntil.toLocaleString(languageCode, {
                    day: '2-digit',
                    month: 'long',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false,
                    timeZone: this.timezone
                })
            ]
        );
    }
    else {

        if( !!this.requests?.mfaDeactivation?.lockedUntil ){
            unsetLockedOut = true;
            updateMfaDeactivationRequest["requests.mfaDeactivation.attempts"] = 1;
        }
        else{
            if ( !!this.requests?.mfaDeactivation?.attempts && AUTHENTICATION.ACTIVATE_MFA_TIMEOUT && this.requests.mfaDeactivation.attempts >= (AUTHENTICATION.MFA_DISABLE_MAX_ATTEMPTS - 1)) {
                updateMfaDeactivationRequest["requests.mfaDeactivation.lockedUntil"] = new Date(now.getTime() + AUTHENTICATION.MFA_DISABLE_LOCKOUT_DURATION);
                updateMfaDeactivationRequest["requests.mfaDeactivation.attempts"] = (this.requests.mfaDeactivation.attempts ?? 0) + 1;
            }
            else{
                updateMfaDeactivationRequest["requests.mfaDeactivation.attempts"] = (this.requests?.mfaDeactivation?.attempts ?? 0) + 1;
            }
        }
    }

    const mfaCompanyId =
        this.roles?.[0]?.company?._id?.toString() ??
        this.roles?.[0]?.company?.toString();

    const mfaDisableEmail: MFADisableEmailEvent = {
        eventType: "mfa_disable_email",
        email: this.username,
        userId: this._id.toString(),
        resetCode: deactivationCode,
        fullName: this.name + " " + this.surname,
        languageCode: languageCode,
        timestamp: Date.now(),
        companyId: mfaCompanyId,
    }

    await sendAccountEmailAfterCommit(session, logger, "MFA deactivation", () => publishMfaDisableEmailEvent(mfaDisableEmail), () => SendMfaDisableEmail(mfaDisableEmail));

    const { userService } = await getServices();
    // Use auditUserId from $locals if set (for public endpoints, this will be the user's own ID for self-action)
    // Otherwise, use the user's own ID as fallback for self-service actions
    const auditUserId = this.$locals?.auditUserId || this._id;
    await userService.updateByIdOrThrow(
        this._id,
        {
            $set: updateMfaDeactivationRequest,
            $unset: {
                ...(
                    unsetLockedOut ? {
                        "requests.mfaDeactivation.lockedUntil": "",
                    } : {}
                )
            }
        },
        { session, logger, auditUserId: auditUserId.toString() }
    );

}

UserSchema.methods.sendForgotPasswordEmail = async function (languageCode: string = CONSTANTS.DEFAULT_LANGUAGE, session?: ClientSession, logger?: serverLogger, origin?: string){

    const now = new Date();

    const resetCode = generateRandomString(64);
    let updateForgotPasswordRequest = {
        "requests.passwordReset.code": resetCode
    }

    let unsetLockedOut = false;
    if( this.requests?.passwordReset?.lockedUntil && new Date(this.requests.passwordReset.lockedUntil).getTime() > now.getTime() ){
        throw apiValidationException(
            "reset_password_link_sent_too_many_times",
            null,
            null,
            languageCode,
            [
                this.requests.passwordReset.lockedUntil.toLocaleString(languageCode, {
                    day: '2-digit',
                    month: 'long',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false,
                    timeZone: this.timezone
                })
            ]
        );
    }
    else {
        if( !!this.requests?.passwordReset?.lockedUntil ){
            unsetLockedOut = true;
            updateForgotPasswordRequest["requests.passwordReset.attempts"] = 1;
        }
        else{
            if (this.requests?.passwordReset?.attempts && AUTHENTICATION.ACTIVATE_PASSWORD_RESET_TIMEOUT && this.requests.passwordReset.attempts >= (AUTHENTICATION.PASSWORD_RESET_MAX_ATTEMPTS - 1)) {
                updateForgotPasswordRequest["requests.passwordReset.lockedUntil"] = new Date(now.getTime() + AUTHENTICATION.PASSWORD_RESET_LOCKOUT_DURATION);
                updateForgotPasswordRequest["requests.passwordReset.attempts"] = (this.requests?.passwordReset?.attempts ?? 0) + 1;
            }
            else{
                updateForgotPasswordRequest["requests.passwordReset.attempts"] = (this.requests?.passwordReset?.attempts ?? 0) + 1;
            }
        }
        updateForgotPasswordRequest["requests.passwordReset.opened"] = false;
    }

    const forgotPasswordCompanyId =
        this.roles?.[0]?.company?._id?.toString() ??
        this.roles?.[0]?.company?.toString();

    let forgotPasswordEmail: ForgotPasswordEmailEvent = {
        eventType: "forgot_password_email",
        email: this.username,
        userId: this._id.toString(),
        resetCode: resetCode,
        fullName: this.name + " " + this.surname,
        expiresAfterOpening: AUTHENTICATION.PASSWORD_RESET_EXPIRE_AFTER_OPEN,
        languageCode: languageCode,
        timestamp: Date.now(),
        companyId: forgotPasswordCompanyId,
        ...(origin ? {origin} : {}),
    }

    await sendAccountEmailAfterCommit(session, logger, "password reset", () => publishForgotPasswordEmailEvent(forgotPasswordEmail), () => SendForgotPasswordEmail(forgotPasswordEmail));

    const { userService } = await getServices();
    // Use auditUserId from $locals if set (for public endpoints, this will be the user's own ID for self-action)
    // Otherwise, use the user's own ID as fallback for self-service actions
    const auditUserId = this.$locals?.auditUserId || this._id;
    await userService.updateByIdOrThrow(
        this._id,
        {
            $set: updateForgotPasswordRequest,
            $unset: {
                ...(
                    unsetLockedOut ? {
                        "requests.passwordReset.lockedUntil": "",
                    } : {}
                )
            }
        },
        { session, logger, languageCode, auditUserId: auditUserId.toString() }
    );

}

UserSchema.methods.sendInvitationEmail = async function (welcomeMessage: string, companyName: string, inviterName: string, languageCode: string = CONSTANTS.DEFAULT_LANGUAGE, companyId: ObjectId, session?: ClientSession, logger?: serverLogger){

    const now = new Date();

    const invitationCode = generateRandomString(64);
    const invitationExpiresAt = new Date();
    invitationExpiresAt.setDate(invitationExpiresAt.getDate() + 7); // Expires in 7 days

    let updateInvitationRequest: Record<string, unknown> = {
        "requests.invitation.code": invitationCode,
        "requests.invitation.invitationExpiresAt": invitationExpiresAt,
        "requests.invitation.welcomeMessage": welcomeMessage || "",
    }

    let unsetLockedOut = false;
    if (this.requests?.invitation?.lockedUntil && new Date(this.requests.invitation.lockedUntil).getTime() > now.getTime()) {
        throw apiValidationException(
            "invitation_link_sent_too_many_times",
            null,
            null,
            languageCode,
            [
                this.requests.invitation.lockedUntil.toLocaleString(languageCode, {
                    day: '2-digit',
                    month: 'long',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false,
                    timeZone: this.timezone
                })
            ]
        );
    }
    else {
        if( this.requests?.invitation?.lockedUntil ){
            unsetLockedOut = true;
            updateInvitationRequest["requests.invitation.attempts"] = 1;
        }
        else{
            if (AUTHENTICATION.ACTIVATE_INVITATION_TIMEOUT && (this.requests?.invitation?.attempts ?? 0) >= (AUTHENTICATION.INVITATION_MAX_ATTEMPTS - 1)) {
                updateInvitationRequest["requests.invitation.lockedUntil"] = new Date(now.getTime() + AUTHENTICATION.INVITATION_LOCKOUT_DURATION);
                updateInvitationRequest["requests.invitation.attempts"] = (this.requests?.invitation?.attempts ?? 0) + 1;
            }
            else{
                unsetLockedOut = true;
                updateInvitationRequest["requests.invitation.attempts"] = (this.requests?.invitation?.attempts ?? 0) + 1;
            }
        }
        updateInvitationRequest["requests.invitation.opened"] = false;
    }

    const invitationEmail: InvitationEmailEvent = {
        eventType: "invitation_email",
        email: this.username,
        userId: this._id.toString(),
        fullName: this.name + " " + this.surname,
        welcomeMessage: welcomeMessage,
        invitationCode: invitationCode,
        inviterName: inviterName,
        companyName: companyName,
        languageCode: languageCode,
        timestamp: Date.now(),
        companyId: companyId.toString(),
    }

    await sendAccountEmailAfterCommit(session, logger, "invitation", () => publishInvitationEmailEvent(invitationEmail), () => SendInvitationEmail(invitationEmail));

    const { userService } = await getServices();
    await userService.updateByIdOrThrow(
        this._id,
        {
            $set: updateInvitationRequest,
            $unset: {
                ...(
                    unsetLockedOut ? {
                        "requests.invitation.lockedUntil": "",
                    } : {}
                )
            }
        },
        {
            session,
            logger,
            languageCode
        });

}

/**
 * Counts a failed sign-in attempt outside the caller's transaction, which rolls back because the attempt failed (the
 * count must stay). Not awaited (TD-B97): when that transaction already wrote this user it holds the user's lock, and
 * a write outside it waits for the lock while the transaction waits for the request, which hung the request until
 * the server's transaction lifetime limit (60 s). The count lands once the request has rolled back.
 */
function countFailedSignIn(user: IUser, companyId: ObjectId): void {
    user.updateUnsuccessfulLogins(companyId).catch((error: unknown) =>
        getLogger("login_attempts").warn(`Failed to count a failed sign-in attempt: ${error instanceof Error ? error.message : String(error)}`));
}

UserSchema.methods.checkPassword =  async function (companyId: ObjectId, candidatePassword: string, languageCode: string = CONSTANTS.DEFAULT_LANGUAGE): Promise<void>{
    if( !(await bcrypt.compare(candidatePassword, this.password)) ){
        countFailedSignIn(this, companyId);
        throw apiValidationException("invalid_credentials", null, null, languageCode);
    }
}

UserSchema.methods.checkAccountAccessibility = async function (companyId: ObjectId, languageCode: string = CONSTANTS.DEFAULT_LANGUAGE, session?: ClientSession, logger?: serverLogger){

    // A banned account opens no company at all (D191).
    if (this.bannedAt) {
        throw apiValidationException("account_banned", null, null, languageCode);
    }
    const companyRole = findCompanyRole(this.roles, companyId);
    if (!companyRole) {
        throw apiValidationException("company_role_not_found", null, null, languageCode);
    }
    // if the user is locked out due to many unsuccessful login attempts
    if (companyRole.lockedOutUntil && companyRole.lockedOutUntil > new Date()) {
        throw apiValidationException(
            "user_locked_out",
            null,
            null,
            languageCode,
            [
                companyRole.lockedOutUntil.toLocaleString(languageCode, {
                    day: '2-digit',
                    month: 'long',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false,
                    timeZone: this.timezone
                })
            ]
        );
    }
    // if admin deactivates the user account
    if( companyRole.active !== "active" ) {
        throw apiValidationException("user_not_active", null, null, languageCode);
    }

    // if the account is not active, it may be that it has not been activated (activation link not opened)
    if( !this.isEmailVerified){
        // Send activation email
        await this.sendActivationEmail(this.username, languageCode, session, logger);
        throw apiValidationException("activation_link_not_opened", null, null, languageCode);
    }
}

UserSchema.methods.updateUnsuccessfulLogins = async function (companyId: ObjectId, session?: ClientSession){
    const companyRole = findCompanyRole(this.roles, companyId);
    if (!companyRole) {
        throw apiValidationException("company_role_not_found", null, null, CONSTANTS.DEFAULT_LANGUAGE);
    }

    companyRole.unsuccessfulLogins = (companyRole.unsuccessfulLogins || 0) + 1;
    if (companyRole.unsuccessfulLogins >= AUTHENTICATION.LOGIN_MAX_ATTEMPTS) {
        if( AUTHENTICATION.ACTIVATE_LOGIN_LOCKOUT ){
            companyRole.lockedOutUntil = new Date(Date.now() + AUTHENTICATION.LOGIN_LOCKOUT_DURATION);
        }
        else{
            companyRole.active = "inactive";
        }
    }
    await this.save({session});
}

UserSchema.methods.resetUnsuccessfulLogins = async function (companyId: ObjectId, session?: ClientSession){
    const companyRole = findCompanyRole(this.roles, companyId);
    if (!companyRole) {
        throw apiValidationException("company_role_not_found", null, null, CONSTANTS.DEFAULT_LANGUAGE);
    }
    companyRole.unsuccessfulLogins = 0;
    // Ensure auditUserId is set in $locals (should be set by caller for public endpoints)
    // If not set, use user's own ID as fallback for self-service actions
    if (!this.$locals) {
        this.$locals = {};
    }
    if (!this.$locals.auditUserId) {
        this.$locals.auditUserId = this._id;
    }
    await this.save({session});
}

UserSchema.methods.getUnsuccessfulLogins = async function (companyId: ObjectId): Promise<number>{
    const companyRole = findCompanyRole(this.roles, companyId);
    if (!companyRole) {
        return 0;
    }
    return companyRole.unsuccessfulLogins || 0;
}

UserSchema.methods.isUserActive = async function (companyId: ObjectId): Promise<boolean>{
    const companyRole = findCompanyRole(this.roles, companyId);
    return companyRole?.active === "active";
}

UserSchema.methods.changeAccountStatus = async function (companyId: ObjectId, status: boolean, session?: ClientSession){
    const companyRole = findCompanyRole(this.roles, companyId);
    if (!companyRole) {
        throw apiValidationException("company_role_not_found", null, null, CONSTANTS.DEFAULT_LANGUAGE);
    }
    companyRole.active = status ? "active" : "inactive";
    await this.save({session});
}

/**
 * Resolves admin status and permission tags for this user in one pass.
 *
 * `isAdmin` and `getCompanyRolePermissions` both derive from the same role documents, so
 * callers that need both (authMW does, on every private request) should ask once rather
 * than resolve the roles twice. Backed by the Redis role cache.
 */
UserSchema.methods.getCompanyAccess = async function (companyId: ObjectId, modules?: readonly string[], extraTagPrefixes?: readonly string[]): Promise<{isAdmin: boolean, permissions: string[]}> {
    const companyRole = findCompanyRole(this.roles, companyId);
    const roleIds = companyRole?.roles?.map((role) => role._id) ?? [];
    if (!roleIds.length) {
        return {isAdmin: false, permissions: []};
    }

    // Resolved through the Redis-backed role cache: populating the permission refs here
    // hydrated thousands of documents on every private request just to read their tags.
    // Permissions of modules the company does not have are left out, admins included.
    // The roles belong to `companyId`, which need not be the request's tenant: the companies list asks
    // for each of the user's companies (D16).
    // The platform company keeps the platform collections of every module (D195, D197); authMW already knows the company and passes them.
    const platformLists = extraTagPrefixes
        ?? (await model("Company").exists({_id: companyId, isPlatformOwner: true}) ? platformTagPrefixes() : []);
    const {isAdmin, tags} = await withTenant(companyId, async () => getRolesAccess(roleIds, modules ?? await getCompanyModules(companyId), platformLists));
    return {isAdmin, permissions: tags};
}

UserSchema.methods.getCompanyRolePermissions = async function (companyId: ObjectId): Promise<string[]> {
    const {permissions} = await this.getCompanyAccess(companyId);
    return permissions;
}

UserSchema.methods.companyRoleHasPermission = async function(companyId: ObjectId, permission: string): Promise<boolean> {
    const {permissions} = await this.getCompanyAccess(companyId);
    return permissions.includes(permission);
}

UserSchema.methods.hasAtLeastOneRole = async function (companyId: ObjectId){
    return this.roles?.some((role: IEmbeddedCompanyRole) => role.company?._id.equals(companyId)) ?? false;
}

UserSchema.methods.getUserRoles = async function (companyId: ObjectId): Promise<IRole[]> {
    const companyRole = findCompanyRole(this.roles, companyId);
    if (!companyRole?.roles?.length) {
        return [];
    }
    const roleIds = companyRole.roles.map((role) => role._id);
    if (!roleIds.length) {
        return [];
    }

    const { roleService } = await getServices();
    // `companyId`'s roles, whichever company the request is for (D16).
    return withTenant(companyId, () => roleService.find({_id: {$in: roleIds}}, {}));
};

UserSchema.methods.getCompanies = async function (): Promise<{_id: ObjectId, name: string}[]>{
    // Only populate if not already populated
    if (!this.companies || this.companies.length === 0 || typeof this.companies[0] === 'object' && !this.companies[0].name) {
        await this.populate({
            path: "companies",
            select: "_id name",
        });
    }

    // Direct mapping without unnecessary iteration
    return (this.companies as any[]).map(company => ({
        _id: company._id,
        name: company.name
    }));
}

UserSchema.methods.getCompanyIds = async function (): Promise<ObjectId[]>{
    return this.companies?.map((company: ICompany) => company._id) ?? [];
}

UserSchema.methods.isAdmin = async function (companyId: ObjectId): Promise<boolean>{
    const {isAdmin} = await this.getCompanyAccess(companyId);
    return isAdmin;
}

// Plugin exceptions (do not apply the Country stack):
// - ownershipPlugin: a user belongs to many companies (`companies` / `roles`), not one `company`.
// lifeCyclePlugin applies (D68) and keeps the timestamp fields declared below; it adds no `{company: 1, _id: 1}`
// index here (no `company` path), and `registerDate` remains the join timestamp.
// - softDeletePlugin: users are not soft-deleted (model delete/restore are no-permission).
auditPlugin(UserSchema);
// A membership holds only roles of its own company (D104).
checkTenantReferences(UserSchema, "roles.company");
for (const path of ["createdAt", "updatedAt"] as const) {
    const schemaType = UserSchema.path(path);
    if (!schemaType) continue;
    schemaType.options.dynamicTableConfiguration = {
        filterable: true,
        sortable: true,
        cellType: COLUMN_TYPE.DATETIME,
    };
    schemaType.options.permissions = {
        self: {write: "no-permission"},
        others: {write: "no-permission"},
    };
}
applyUserIndexes(UserSchema);
lifeCyclePlugin(UserSchema);
/** Required account fields set by their own flows: the email-derived username, the hashed password, the derived full name. */
validateSchemaDefAgainstMongoose(UserSchema, UserSchemaDef, "User", ["username", "password", "fullName"]);
const User = model<IUser>("User", UserSchema);
normalizeSchemaPermissions(User);
export default User;

addModelData(User)
